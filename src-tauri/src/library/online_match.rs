use std::collections::HashMap;
use std::io::Write;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};

use crate::library::playlist::replace_file_safely;
use crate::locale::{format_i18n, format_i18n_param};

const MAX_COVER_BYTES: usize = 10 * 1024 * 1024;
const MAX_COVER_REDIRECTS: usize = 3;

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

fn is_allowed_cover_domain(host: &str) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    lower == "music.163.com"
        || lower.ends_with(".music.126.net")
        || lower == "music.126.net"
        || lower == "y.gtimg.cn"
        || lower == "y.qq.com"
        || lower.ends_with(".qpic.cn")
        || lower == "qpic.cn"
}

/// 校验并归一化远程封面 URL：仅允许 HTTPS 与受信任的音乐封面 CDN 域名，拦截内网 IP、非标准端口、凭据与越界跳转。
pub(crate) fn validate_and_normalize_cover_url(raw: &str) -> Result<reqwest::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("封面地址为空".to_string());
    }

    let mut url = reqwest::Url::parse(trimmed).map_err(|e| format!("封面地址格式无效: {e}"))?;
    if url.scheme().eq_ignore_ascii_case("http") {
        url.set_scheme("https")
            .map_err(|_| "封面地址升级 HTTPS 失败".to_string())?;
    }
    if !url.scheme().eq_ignore_ascii_case("https") {
        return Err("仅支持 HTTPS 远程封面地址".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("封面地址不允许携带认证凭据".to_string());
    }
    if url.port().is_some_and(|p| p != 443) {
        return Err("封面地址不允许非标准端口".to_string());
    }

    let host_domain = url.host_str().unwrap_or("");

    if host_domain.is_empty()
        || host_domain.eq_ignore_ascii_case("localhost")
        || host_domain.parse::<std::net::IpAddr>().is_ok()
        || (host_domain.starts_with('[') && host_domain.ends_with(']'))
    {
        return Err("封面地址不允许指向 IP 或本地主机".to_string());
    }

    if !is_allowed_cover_domain(host_domain) {
        return Err(format!("封面域名不在允许的音乐 CDN 白名单内: {host_domain}"));
    }

    Ok(url)
}

fn normalize_cover_url(raw: &str) -> Option<String> {
    validate_and_normalize_cover_url(raw)
        .ok()
        .map(|u| u.to_string())
}

fn build_cover_http_client() -> Result<reqwest::Client, String> {
    let redirect_policy = Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_COVER_REDIRECTS {
            return attempt.error("封面下载重定向次数过多");
        }
        if let Err(err) = validate_and_normalize_cover_url(attempt.url().as_str()) {
            return attempt.error(err);
        }
        attempt.follow()
    });

    reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
        .timeout(Duration::from_secs(10))
        .redirect(redirect_policy)
        .build()
        .map_err(|e| e.to_string())
}

/// 校验图片字节流魔数是否属于受支持的常见位图格式（JPEG / PNG / WebP / BMP / GIF）。
pub(crate) fn is_valid_image_magic(bytes: &[u8]) -> bool {
    if bytes.len() >= 3 && bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return true;
    }
    if bytes.len() >= 8 && bytes.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return true;
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return true;
    }
    if bytes.len() >= 2 && bytes.starts_with(b"BM") {
        return true;
    }
    if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return true;
    }
    false
}

fn check_netease_response_code(json: &serde_json::Value) -> Result<(), String> {
    if let Some(code) = json.get("code").and_then(|v| v.as_i64()) {
        if code != 200 {
            if matches!(code, -460 | 405 | 406) {
                return Err(format_i18n("onlineRateLimited"));
            }
            return Err(format_i18n_param("onlineHttpError", "detail", &code.to_string()));
        }
    }
    Ok(())
}

pub(crate) fn parse_search_candidates_json(
    json: &serde_json::Value,
) -> Result<Vec<OnlineMatchCandidate>, String> {
    check_netease_response_code(json)?;

    let mut candidates = Vec::new();
    if let Some(songs) = json
        .get("result")
        .and_then(|r| r.get("songs"))
        .and_then(|s| s.as_array())
    {
        for song in songs {
            let id = song.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
            let title = song
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("未知")
                .to_string();

            let artist_names: Vec<&str> = song
                .get("artists")
                .and_then(|a| a.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|art| art.get("name").and_then(|n| n.as_str()))
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            let artist = if artist_names.is_empty() {
                "未知".to_string()
            } else {
                artist_names.join(" / ")
            };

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

    Ok(candidates)
}

pub(crate) fn parse_lyric_response_json(
    json: &serde_json::Value,
) -> Result<OnlineLyricResult, String> {
    check_netease_response_code(json)?;

    if json.get("nolyric").and_then(|v| v.as_bool()) == Some(true)
        || json.get("uncollected").and_then(|v| v.as_bool()) == Some(true)
    {
        return Err(format_i18n("onlineNoLyric"));
    }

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
        Ok(r) => match r.error_for_status() {
            Ok(ok_res) => ok_res,
            Err(e) => {
                tracing::warn!("批量获取歌曲封面详情响应异常: {e}");
                return map;
            }
        },
        Err(e) => {
            tracing::warn!("批量获取歌曲封面详情失败: {e}");
            return map;
        }
    };

    let json: serde_json::Value = match res.json().await {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!("解析歌曲封面详情 JSON 失败: {e}");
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

/// 通过网易云公开搜索端点检索最多 8 条候选曲目，识别风控并拼接多歌手名，批量补全 HTTPS 专辑封面 URL。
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
        .map_err(|e| format_i18n_param("onlineNetworkError", "detail", &e.to_string()))?
        .error_for_status()
        .map_err(|e| format_i18n_param("onlineNetworkError", "detail", &e.to_string()))?;

    let json: serde_json::Value = res.json().await.map_err(|e| format!("解析 JSON 失败: {e}"))?;
    let mut candidates = parse_search_candidates_json(&json)?;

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
        .map_err(|e| format_i18n_param("onlineNetworkError", "detail", &e.to_string()))?
        .error_for_status()
        .map_err(|e| format_i18n_param("onlineNetworkError", "detail", &e.to_string()))?;

    let json: serde_json::Value = res.json().await.map_err(|e| format!("解析 JSON 失败: {e}"))?;
    parse_lyric_response_json(&json)
}

/// 安全下载远程封面图片（校验域名白名单、限制重定向与 10 MiB 上限、核验图片魔数）并原子写入 `target_path`。
pub async fn download_cover_to_file(cover_url: &str, target_path: &Path) -> Result<(), String> {
    let safe_url = validate_and_normalize_cover_url(cover_url)?;
    let client = build_cover_http_client()?;

    let mut res = client
        .get(safe_url)
        .header("Referer", "https://music.163.com")
        .send()
        .await
        .map_err(|e| format_i18n_param("onlineNetworkError", "detail", &e.to_string()))?
        .error_for_status()
        .map_err(|e| format_i18n_param("onlineNetworkError", "detail", &e.to_string()))?;

    if res.content_length().is_some_and(|len| len > MAX_COVER_BYTES as u64) {
        return Err(format_i18n("onlineCoverTooLarge"));
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = res
        .chunk()
        .await
        .map_err(|e| format_i18n_param("onlineNetworkError", "detail", &e.to_string()))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_COVER_BYTES {
            return Err(format_i18n("onlineCoverTooLarge"));
        }
        bytes.extend_from_slice(&chunk);
    }

    if bytes.is_empty() || !is_valid_image_magic(&bytes) {
        return Err(format_i18n("onlineInvalidImage"));
    }

    if let Some(parent) = target_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {e}"))?;
        }
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let file_name = target_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("cover.jpg");
    let tmp_path = target_path.with_file_name(format!(".{file_name}.{nanos}.tmp"));

    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp_path)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("写入临时封面文件失败: {e}"));
    }

    if let Err(e) = replace_file_safely(&tmp_path, target_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("写入封面文件失败: {e}"));
    }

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_cover_url_ssrf_and_image_magic_validation() {
        assert!(validate_and_normalize_cover_url("http://p1.music.126.net/abc.jpg").is_ok());
        assert!(validate_and_normalize_cover_url("https://y.gtimg.cn/music/photo.jpg").is_ok());
        assert!(validate_and_normalize_cover_url("https://img.qpic.cn/123.png").is_ok());

        // 拦截 SSRF / 内网 / 伪造前缀域名 / 非法协议 / 凭据 / 端口
        assert!(validate_and_normalize_cover_url("http://127.0.0.1/test.jpg").is_err());
        assert!(validate_and_normalize_cover_url("http://169.254.169.254/latest/meta-data").is_err());
        assert!(validate_and_normalize_cover_url("https://localhost/cover.jpg").is_err());
        assert!(validate_and_normalize_cover_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_and_normalize_cover_url("https://evilmusic.126.net/x.jpg").is_err());
        assert!(validate_and_normalize_cover_url("https://user:pass@p1.music.126.net/x.jpg").is_err());
        assert!(validate_and_normalize_cover_url("https://p1.music.126.net:8443/x.jpg").is_err());

        assert!(is_valid_image_magic(&[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(is_valid_image_magic(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
        assert!(is_valid_image_magic(b"RIFF1234WEBP"));
        assert!(!is_valid_image_magic(b"<html>not an image</html>"));
    }

    #[test]
    fn test_netease_risk_control_and_multi_artists() {
        let risk_json = serde_json::json!({ "code": -460, "msg": "Cheating" });
        let err = parse_search_candidates_json(&risk_json).unwrap_err();
        assert_eq!(err, "i18n:onlineRateLimited");

        let ok_json = serde_json::json!({
            "code": 200,
            "result": {
                "songs": [{
                    "id": 42,
                    "name": "合唱曲",
                    "artists": [
                        { "name": "歌手甲" },
                        { "name": "歌手乙" }
                    ],
                    "album": {
                        "name": "测试专辑",
                        "picUrl": "http://p2.music.126.net/cover.jpg"
                    }
                }]
            }
        });
        let list = parse_search_candidates_json(&ok_json).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].artist, "歌手甲 / 歌手乙");
        assert_eq!(
            list[0].cover_url.as_deref(),
            Some("https://p2.music.126.net/cover.jpg")
        );

        let nolyric_json = serde_json::json!({ "code": 200, "nolyric": true });
        assert!(parse_lyric_response_json(&nolyric_json).is_err());
    }
}
