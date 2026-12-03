use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OnlineMatchCandidate {
    pub id: i64,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub cover_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OnlineLyricResult {
    pub lrc: String,
    pub tlyric: Option<String>,
}

fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())
}

fn normalize_cover_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix("http://") {
        Some(format!("https://{rest}"))
    } else {
        Some(trimmed.to_string())
    }
}

// search/get/web 端点默认不返回 album.picUrl，需通过 song/detail 批量补全；请求失败时静默降级返回空映射
async fn fetch_batch_cover_urls(client: &reqwest::Client, song_ids: &[i64]) -> HashMap<i64, String> {
    let mut map = HashMap::new();
    if song_ids.is_empty() {
        return map;
    }

    let ids_param = song_ids
        .iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(",");
    let detail_url = format!("https://music.163.com/api/song/detail/?ids=%5B{ids_param}%5D");

    let res = match client
        .get(&detail_url)
        .header("Referer", "https://music.163.com")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("批量获取歌曲封面详情失败: {e}");
            return map;
        }
    };

    let json: serde_json::Value = match res.json().await {
        Ok(v) => v,
        Err(e) => {
            eprintln!("解析歌曲封面详情 JSON 失败: {e}");
            return map;
        }
    };

    if let Some(songs) = json.get("songs").and_then(|s| s.as_array()) {
        for song in songs {
            let id = song.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            if id <= 0 {
                continue;
            }
            if let Some(pic_url) = song
                .get("album")
                .and_then(|alb| alb.get("picUrl"))
                .and_then(|u| u.as_str())
                .and_then(normalize_cover_url)
            {
                map.insert(id, pic_url);
            }
        }
    }

    map
}

/// 通过网易云公开搜索端点检索最多 8 条候选曲目，并批量补全缺失的 HTTPS 专辑封面 URL；网络或 JSON 异常返回 `Err`。
pub async fn search_online_candidates(keyword: &str) -> Result<Vec<OnlineMatchCandidate>, String> {
    let client = build_http_client()?;

    let url = format!(
        "https://music.163.com/api/search/get/web?csrf_token=&hlpretag=&hlposttag=&s={}&type=1&offset=0&total=true&limit=8",
        urlencoding_simple(keyword)
    );

    let res = client
        .get(&url)
        .header("Referer", "https://music.163.com")
        .send()
        .await
        .map_err(|e| format!("网络请求失败: {e}"))?;

    let json: serde_json::Value = res.json().await.map_err(|e| format!("解析 JSON 失败: {e}"))?;

    let mut candidates = Vec::new();

    if let Some(songs) = json.get("result").and_then(|r| r.get("songs")).and_then(|s| s.as_array()) {
        for song in songs {
            let id = song.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            let title = song.get("name").and_then(|v| v.as_str()).unwrap_or("未知").to_string();

            let artist = song
                .get("artists")
                .and_then(|a| a.as_array())
                .and_then(|arr| arr.first())
                .and_then(|art| art.get("name"))
                .and_then(|n| n.as_str())
                .unwrap_or("未知")
                .to_string();

            let album = song
                .get("album")
                .and_then(|alb| alb.get("name"))
                .and_then(|n| n.as_str())
                .unwrap_or("未知")
                .to_string();

            let cover_url = song
                .get("album")
                .and_then(|alb| alb.get("picUrl"))
                .and_then(|u| u.as_str())
                .and_then(normalize_cover_url);

            candidates.push(OnlineMatchCandidate {
                id,
                title,
                artist,
                album,
                cover_url,
            });
        }
    }

    let missing_ids: Vec<i64> = candidates
        .iter()
        .filter(|c| c.cover_url.is_none() && c.id > 0)
        .map(|c| c.id)
        .collect();

    if !missing_ids.is_empty() {
        let cover_map = fetch_batch_cover_urls(&client, &missing_ids).await;
        for candidate in &mut candidates {
            if candidate.cover_url.is_none() {
                if let Some(url) = cover_map.get(&candidate.id) {
                    candidate.cover_url = Some(url.clone());
                }
            }
        }
    }

    Ok(candidates)
}

/// 按网易云歌曲 ID 获取原始 LRC 歌词与可选双语译文（无译文时 `tlyric` 为 `None`）。
pub async fn fetch_online_lyrics(song_id: i64) -> Result<OnlineLyricResult, String> {
    let client = build_http_client()?;

    let url = format!(
        "https://music.163.com/api/song/lyric?os=pc&id={}&lv=-1&kv=-1&tv=-1",
        song_id
    );

    let res = client
        .get(&url)
        .header("Referer", "https://music.163.com")
        .send()
        .await
        .map_err(|e| format!("网络请求失败: {e}"))?;

    let json: serde_json::Value = res.json().await.map_err(|e| format!("解析 JSON 失败: {e}"))?;

    let lrc = json
        .get("lrc")
        .and_then(|l| l.get("lyric"))
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();

    let tlyric = json
        .get("tlyric")
        .and_then(|t| t.get("lyric"))
        .and_then(|s| s.as_str())
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string());

    Ok(OnlineLyricResult { lrc, tlyric })
}

/// 下载远程封面图片并写入 `target_path`（自动创建父目录）；HTTP 非 2xx 或读写失败返回 `Err`。
pub async fn download_cover_to_file(cover_url: &str, target_path: &Path) -> Result<(), String> {
    let client = build_http_client()?;
    let res = client
        .get(cover_url)
        .header("Referer", "https://music.163.com")
        .send()
        .await
        .map_err(|e| format!("下载封面失败: {e}"))?
        .error_for_status()
        .map_err(|e| format!("封面响应异常: {e}"))?;

    let bytes = res
        .bytes()
        .await
        .map_err(|e| format!("读取图片数据失败: {e}"))?;

    if let Some(parent) = target_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    std::fs::write(target_path, &bytes).map_err(|e| format!("写入文件失败: {e}"))?;
    Ok(())
}

fn urlencoding_simple(s: &str) -> String {
    let mut encoded = String::new();
    for byte in s.bytes() {
        match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char);
            }
            _ => {
                encoded.push_str(&format!("%{:02X}", byte));
            }
        }
    }
    encoded
}
