/// 将毫秒转换为 WinRT `TimeSpan.Duration`（100 纳秒单位）。
pub fn ms_to_winrt_timespan(ms: u32) -> i64 {
    (ms as i64).saturating_mul(10_000)
}

/// 将 WinRT `TimeSpan.Duration`（100 纳秒单位）转换为毫秒（负值钳制为 `0`）。
pub fn timespan_to_ms(duration_100ns: i64) -> u32 {
    if duration_100ns <= 0 {
        return 0;
    }
    let ms = duration_100ns / 10_000;
    ms.min(u32::MAX as i64) as u32
}

#[cfg(target_os = "windows")]
mod win_impl {
    use super::*;
    use std::ffi::c_void;
    use std::path::{Path, PathBuf};
    use std::sync::mpsc;
    use std::sync::Arc;
    use tauri::{AppHandle, Emitter};
    use windows::core::{factory, HSTRING};
    use windows::Foundation::{TimeSpan, TypedEventHandler};
    use windows::Media::{
        MediaPlaybackStatus, MediaPlaybackType, PlaybackPositionChangeRequestedEventArgs,
        SystemMediaTransportControls, SystemMediaTransportControlsButton,
        SystemMediaTransportControlsButtonPressedEventArgs,
        SystemMediaTransportControlsTimelineProperties,
    };
    use windows::Storage::Streams::{
        DataWriter, InMemoryRandomAccessStream, RandomAccessStreamReference,
    };
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
    use windows::Win32::System::WinRT::ISystemMediaTransportControlsInterop;

    use crate::library::db::LibraryDatabase;
    use crate::library::load_thumb_cover_bytes_for_track;
    use crate::library::metadata::read_embedded_cover;

    const MAX_SMTC_COVER_BYTES: usize = 10 * 1024 * 1024;

    struct ComMtaGuard(bool);

    impl Drop for ComMtaGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }

    pub(in crate::windows_integration) enum SmtcCmd {
        UpdateMetadata {
            track_id: Option<i64>,
            title: String,
            artist: String,
            album: String,
            file_path: Option<PathBuf>,
            custom_cover_path: Option<PathBuf>,
        },
        UpdatePlaybackStatus {
            is_playing: bool,
            has_track: bool,
        },
        UpdateTimeline {
            position_ms: u32,
            duration_ms: u32,
        },
        Shutdown,
    }

    fn read_cover_file_bounded(path: &Path, max_bytes: usize) -> Option<Vec<u8>> {
        use std::io::Read;

        let meta = std::fs::metadata(path).ok()?;
        if !meta.is_file() || meta.len() == 0 || meta.len() > max_bytes as u64 {
            return None;
        }
        let file = std::fs::File::open(path).ok()?;
        let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes));
        let mut limited = file.take((max_bytes + 1) as u64);
        if limited.read_to_end(&mut buf).is_err() || buf.is_empty() || buf.len() > max_bytes {
            return None;
        }
        Some(buf)
    }

    fn load_folder_sidecar_cover_bytes(audio_path: &Path) -> Option<Vec<u8>> {
        let parent = audio_path.parent()?;
        const SIDE_CAR_COVERS: &[&str] = &[
            "cover.jpg",
            "cover.jpeg",
            "cover.png",
            "folder.jpg",
            "folder.jpeg",
            "folder.png",
            "front.jpg",
            "front.png",
        ];
        for name in SIDE_CAR_COVERS {
            let candidate = parent.join(name);
            if let Some(bytes) = read_cover_file_bounded(&candidate, MAX_SMTC_COVER_BYTES) {
                return Some(bytes);
            }
        }
        None
    }

    fn load_cover_bytes_for_smtc(
        audio_path: &Path,
        custom_cover_path: Option<&Path>,
    ) -> Option<Vec<u8>> {
        if let Some(cover_path) = custom_cover_path {
            if let Some(bytes) = read_cover_file_bounded(cover_path, MAX_SMTC_COVER_BYTES) {
                return Some(bytes);
            }
        }
        if let Some(cover) = read_embedded_cover(audio_path) {
            if !cover.data.is_empty() && cover.data.len() <= MAX_SMTC_COVER_BYTES {
                return Some(cover.data);
            }
        }
        for ext in ["jpg", "jpeg", "png"] {
            let same_name = audio_path.with_extension(ext);
            if let Some(bytes) = read_cover_file_bounded(&same_name, MAX_SMTC_COVER_BYTES) {
                return Some(bytes);
            }
        }
        load_folder_sidecar_cover_bytes(audio_path)
    }

    pub(in crate::windows_integration) fn run_smtc_worker(
        app: AppHandle,
        main_hwnd_val: isize,
        db: Arc<LibraryDatabase>,
        covers_cache_dir: PathBuf,
        rx: mpsc::Receiver<SmtcCmd>,
    ) {
        let com_hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if com_hr.is_err() {
            tracing::warn!("SMTC 工作线程 COM MTA 初始化失败: {:?}", com_hr);
        }
        // 必须在任何 WinRT/COM 对象之前构造，保证逆序析构时先释放 smtc 再 CoUninitialize
        let _com_guard = ComMtaGuard(com_hr.is_ok());

        let smtc_res: windows::core::Result<SystemMediaTransportControls> = unsafe {
            factory::<SystemMediaTransportControls, ISystemMediaTransportControlsInterop>()
                .and_then(|interop| interop.GetForWindow(HWND(main_hwnd_val as *mut c_void)))
        };

        let smtc = match smtc_res {
            Ok(ctrl) => ctrl,
            Err(err) => {
                tracing::warn!("获取 Windows SMTC 实例失败: {err}");
                return;
            }
        };

        let _ = smtc.SetIsEnabled(true);
        let _ = smtc.SetIsPlayEnabled(true);
        let _ = smtc.SetIsPauseEnabled(true);
        let _ = smtc.SetIsStopEnabled(true);
        let _ = smtc.SetIsNextEnabled(true);
        let _ = smtc.SetIsPreviousEnabled(true);
        let _ = smtc.SetPlaybackStatus(MediaPlaybackStatus::Closed);

        let app_btn = app.clone();
        let btn_token = smtc
            .ButtonPressed(&TypedEventHandler::<
                SystemMediaTransportControls,
                SystemMediaTransportControlsButtonPressedEventArgs,
            >::new(move |_sender, args| {
                if let Some(args) = args {
                    if let Ok(button) = args.Button() {
                        let action = match button {
                            SystemMediaTransportControlsButton::Play => Some("play"),
                            SystemMediaTransportControlsButton::Pause => Some("pause"),
                            SystemMediaTransportControlsButton::Stop => Some("stop"),
                            SystemMediaTransportControlsButton::Next => Some("next"),
                            SystemMediaTransportControlsButton::Previous => Some("previous"),
                            _ => None,
                        };
                        if let Some(act) = action {
                            let _ = app_btn.emit("player://smtc-action", act);
                        }
                    }
                }
                Ok(())
            }))
            .ok();

        let app_seek = app.clone();
        let pos_token = smtc
            .PlaybackPositionChangeRequested(&TypedEventHandler::<
                SystemMediaTransportControls,
                PlaybackPositionChangeRequestedEventArgs,
            >::new(move |_sender, args| {
                if let Some(args) = args {
                    if let Ok(ts) = args.RequestedPlaybackPosition() {
                        let target_ms = timespan_to_ms(ts.Duration);
                        let _ = app_seek.emit("player://smtc-seek", target_ms);
                    }
                }
                Ok(())
            }))
            .ok();

        while let Ok(first_cmd) = rx.recv() {
            // 排空积压队列并按类型合并，避免快速连切时逐首读盘封面与跨进程 RPC 导致 SMTC 走马灯滞后
            let mut should_shutdown = false;
            let mut latest_meta = None;
            let mut latest_status = None;
            let mut latest_timeline = None;

            for cmd in std::iter::once(first_cmd).chain(rx.try_iter()) {
                match cmd {
                    SmtcCmd::UpdateMetadata {
                        track_id,
                        title,
                        artist,
                        album,
                        file_path,
                        custom_cover_path,
                    } => {
                        latest_meta = Some((
                            track_id,
                            title,
                            artist,
                            album,
                            file_path,
                            custom_cover_path,
                        ));
                    }
                    SmtcCmd::UpdatePlaybackStatus {
                        is_playing,
                        has_track,
                    } => {
                        latest_status = Some((is_playing, has_track));
                    }
                    SmtcCmd::UpdateTimeline {
                        position_ms,
                        duration_ms,
                    } => {
                        latest_timeline = Some((position_ms, duration_ms));
                    }
                    SmtcCmd::Shutdown => {
                        should_shutdown = true;
                        break;
                    }
                }
            }

            if should_shutdown {
                break;
            }

            if let Some((track_id, title, artist, album, file_path, custom_cover_path)) =
                latest_meta
            {
                if let Err(err) = apply_smtc_metadata(
                    &smtc,
                    &db,
                    &covers_cache_dir,
                    track_id,
                    &title,
                    &artist,
                    &album,
                    file_path.as_deref(),
                    custom_cover_path.as_deref(),
                ) {
                    tracing::warn!("更新 SMTC 媒体信息失败: {err}");
                }
            }

            if let Some((is_playing, has_track)) = latest_status {
                let status = if !has_track {
                    MediaPlaybackStatus::Stopped
                } else if is_playing {
                    MediaPlaybackStatus::Playing
                } else {
                    MediaPlaybackStatus::Paused
                };
                let _ = smtc.SetPlaybackStatus(status);
            }

            if let Some((position_ms, duration_ms)) = latest_timeline {
                if let Ok(timeline) = SystemMediaTransportControlsTimelineProperties::new() {
                    let clamped_pos = position_ms.min(duration_ms);
                    let _ = timeline.SetStartTime(TimeSpan { Duration: 0 });
                    let _ = timeline.SetMinSeekTime(TimeSpan { Duration: 0 });
                    let _ = timeline.SetEndTime(TimeSpan {
                        Duration: ms_to_winrt_timespan(duration_ms),
                    });
                    let _ = timeline.SetMaxSeekTime(TimeSpan {
                        Duration: ms_to_winrt_timespan(duration_ms),
                    });
                    let _ = timeline.SetPosition(TimeSpan {
                        Duration: ms_to_winrt_timespan(clamped_pos),
                    });
                    let _ = smtc.UpdateTimelineProperties(&timeline);
                }
            }
        }

        if let Some(token) = btn_token {
            let _ = smtc.RemoveButtonPressed(token);
        }
        if let Some(token) = pos_token {
            let _ = smtc.RemovePlaybackPositionChangeRequested(token);
        }
        let _ = smtc.SetIsEnabled(false);
    }

    fn apply_smtc_metadata(
        smtc: &SystemMediaTransportControls,
        db: &LibraryDatabase,
        covers_cache_dir: &Path,
        track_id: Option<i64>,
        title: &str,
        artist: &str,
        album: &str,
        file_path: Option<&Path>,
        custom_cover_path: Option<&Path>,
    ) -> windows::core::Result<()> {
        let updater = smtc.DisplayUpdater()?;
        let _ = updater.ClearAll();
        updater.SetType(MediaPlaybackType::Music)?;

        let music = updater.MusicProperties()?;
        music.SetTitle(&HSTRING::from(title))?;
        music.SetArtist(&HSTRING::from(artist))?;
        music.SetAlbumTitle(&HSTRING::from(album))?;

        let cover_bytes = if let Some(tid) = track_id {
            load_thumb_cover_bytes_for_track(db, covers_cache_dir, tid)
                .or_else(|| file_path.and_then(load_folder_sidecar_cover_bytes))
        } else {
            file_path.and_then(|path| load_cover_bytes_for_smtc(path, custom_cover_path))
        };
        if let Some(bytes) = cover_bytes {
            if let Err(err) = apply_smtc_thumbnail(&updater, &bytes) {
                tracing::warn!("写入 SMTC 封面缩略图失败: {err}");
            }
        }

        updater.Update()?;
        Ok(())
    }

    fn apply_smtc_thumbnail(
        updater: &windows::Media::SystemMediaTransportControlsDisplayUpdater,
        bytes: &[u8],
    ) -> windows::core::Result<()> {
        let stream = InMemoryRandomAccessStream::new()?;
        let writer = DataWriter::CreateDataWriter(&stream)?;
        writer.WriteBytes(bytes)?;
        writer.StoreAsync()?.get()?;
        writer.FlushAsync()?.get()?;
        let _ = writer.DetachStream();
        stream.Seek(0)?;
        let thumb = RandomAccessStreamReference::CreateFromStream(&stream)?;
        updater.SetThumbnail(&thumb)?;
        Ok(())
    }
}

#[cfg(target_os = "windows")]
pub(super) use win_impl::{run_smtc_worker, SmtcCmd};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_winrt_timespan_conversion() {
        assert_eq!(ms_to_winrt_timespan(0), 0);
        assert_eq!(ms_to_winrt_timespan(12_345), 123_450_000);
        assert_eq!(timespan_to_ms(-500), 0);
        assert_eq!(timespan_to_ms(123_450_000), 12_345);
    }
}
