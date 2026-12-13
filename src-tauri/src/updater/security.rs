use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::time::Duration;

use crate::locale::{format_i18n, format_i18n_param};

pub const GITHUB_REPO_URL: &str = "https://github.com/SansSugar/Rondo";
pub(super) const GITHUB_LATEST_RELEASE_API: &str =
    "https://api.github.com/repos/SansSugar/Rondo/releases/latest";
pub(super) const MAX_UPDATE_PACKAGE_BYTES: u64 = 300 * 1024 * 1024;
pub(super) const MAX_RELEASE_JSON_BYTES: usize = 2 * 1024 * 1024;
pub(super) const MAX_DOWNLOAD_REDIRECTS: usize = 6;

const ALLOWED_GITHUB_RELEASE_PREFIX: &str = "/sanssugar/rondo/releases/download/";

pub(super) fn is_allowed_external_url(url: &reqwest::Url) -> bool {
    if !url.scheme().eq_ignore_ascii_case("https") {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if !host.eq_ignore_ascii_case("github.com") {
        return false;
    }
    let path = url.path();
    path.eq_ignore_ascii_case("/SansSugar/Rondo")
        || path.to_ascii_lowercase().starts_with("/sanssugar/rondo/")
}

pub(super) fn is_allowed_download_host(host: &str) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    lower == "github.com"
        || lower == "objects.githubusercontent.com"
        || lower == "release-assets.githubusercontent.com"
        || lower == "github-releases.githubusercontent.com"
        || lower.ends_with(".githubusercontent.com")
}

pub(super) fn validate_download_url_obj(url: &reqwest::Url) -> Result<(), String> {
    if !url.scheme().eq_ignore_ascii_case("https") {
        return Err(format_i18n("updaterHttpsOnly"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(format_i18n("updaterNoCredentials"));
    }
    let host = url.host_str().unwrap_or("");
    if !is_allowed_download_host(host) {
        return Err(format_i18n_param("updaterHostNotAllowed", "detail", host));
    }
    let host_lower = host.trim_end_matches('.').to_ascii_lowercase();
    if host_lower == "github.com" {
        let path_lower = url.path().to_ascii_lowercase();
        if !path_lower.starts_with(ALLOWED_GITHUB_RELEASE_PREFIX) {
            return Err(format_i18n("updaterPathNotAllowed"));
        }
    }
    Ok(())
}

pub(super) fn validate_download_url(raw: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(raw.trim())
        .map_err(|e| format_i18n_param("updaterDownloadUrlInvalid", "detail", &e.to_string()))?;
    validate_download_url_obj(&url)?;
    Ok(url)
}

pub(super) fn build_github_api_client(current_version: &str) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .user_agent(format!("Rondo/{current_version}"))
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format_i18n_param("updaterClientInitFailed", "detail", &e.to_string()))
}

pub(super) fn build_download_client(current_version: &str) -> Result<reqwest::Client, String> {
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_DOWNLOAD_REDIRECTS {
            return attempt.error("too many redirects");
        }
        if let Err(reason) = validate_download_url_obj(attempt.url()) {
            return attempt.error(reason);
        }
        attempt.follow()
    });
    reqwest::Client::builder()
        .user_agent(format!("Rondo/{current_version}"))
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(300))
        .redirect(redirect_policy)
        .build()
        .map_err(|e| format_i18n_param("updaterClientInitFailed", "detail", &e.to_string()))
}

pub(super) async fn read_bounded_response_bytes(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes as u64 {
            return Err(format_i18n("updaterResponseTooLarge"));
        }
    }
    let mut buf = Vec::with_capacity(
        resp.content_length()
            .map(|n| (n as usize).min(max_bytes))
            .unwrap_or(8192),
    );
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format_i18n_param("updaterParseFailed", "detail", &e.to_string()))?
    {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format_i18n("updaterResponseTooLarge"));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

/// 强制解析 `sha256:<64位十六进制>` 摘要（Fail-Closed，忽略前缀大小写）。
pub(super) fn parse_expected_sha256(raw: Option<&str>) -> Result<String, String> {
    let trimmed = raw.map(str::trim).unwrap_or("");
    if trimmed.is_empty() {
        return Err(format_i18n("updaterDigestMissing"));
    }
    let Some((algo, hex_part)) = trimmed.split_once(':') else {
        return Err(format_i18n("updaterDigestInvalid"));
    };
    if !algo.trim().eq_ignore_ascii_case("sha256") {
        return Err(format_i18n("updaterDigestInvalid"));
    }
    let hex = hex_part.trim();
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format_i18n("updaterDigestInvalid"));
    }
    Ok(hex.to_ascii_lowercase())
}

/// 纯 Rust 标准 SHA-256 计算，用于校验 GitHub Release 提供的资产摘要。
pub(super) fn sha256_file_hex(path: &Path) -> Result<String, String> {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    struct Sha256 {
        state: [u32; 8],
        buffer: [u8; 64],
        buf_len: usize,
        total_bits: u64,
    }

    impl Sha256 {
        fn new() -> Self {
            Self {
                state: [
                    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
                    0x1f83d9ab, 0x5be0cd19,
                ],
                buffer: [0u8; 64],
                buf_len: 0,
                total_bits: 0,
            }
        }

        fn compress(&mut self, block: &[u8; 64]) {
            let mut w = [0u32; 64];
            for (i, chunk) in block.chunks_exact(4).enumerate() {
                w[i] = u32::from_be_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            }
            for i in 16..64 {
                let s0 = w[i - 15].rotate_right(7)
                    ^ w[i - 15].rotate_right(18)
                    ^ (w[i - 15] >> 3);
                let s1 = w[i - 2].rotate_right(17)
                    ^ w[i - 2].rotate_right(19)
                    ^ (w[i - 2] >> 10);
                w[i] = w[i - 16]
                    .wrapping_add(s0)
                    .wrapping_add(w[i - 7])
                    .wrapping_add(s1);
            }
            let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
            for i in 0..64 {
                let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
                let ch = (e & f) ^ ((!e) & g);
                let temp1 = h
                    .wrapping_add(s1)
                    .wrapping_add(ch)
                    .wrapping_add(K[i])
                    .wrapping_add(w[i]);
                let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
                let maj = (a & b) ^ (a & c) ^ (b & c);
                let temp2 = s0.wrapping_add(maj);

                h = g;
                g = f;
                f = e;
                e = d.wrapping_add(temp1);
                d = c;
                c = b;
                b = a;
                a = temp1.wrapping_add(temp2);
            }
            self.state[0] = self.state[0].wrapping_add(a);
            self.state[1] = self.state[1].wrapping_add(b);
            self.state[2] = self.state[2].wrapping_add(c);
            self.state[3] = self.state[3].wrapping_add(d);
            self.state[4] = self.state[4].wrapping_add(e);
            self.state[5] = self.state[5].wrapping_add(f);
            self.state[6] = self.state[6].wrapping_add(g);
            self.state[7] = self.state[7].wrapping_add(h);
        }

        fn update(&mut self, data: &[u8]) {
            self.total_bits = self.total_bits.wrapping_add((data.len() as u64) * 8);
            let mut offset = 0;
            if self.buf_len > 0 {
                let take = (64 - self.buf_len).min(data.len());
                self.buffer[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
                self.buf_len += take;
                offset += take;
                if self.buf_len == 64 {
                    let block = self.buffer;
                    self.compress(&block);
                    self.buf_len = 0;
                }
            }
            while offset + 64 <= data.len() {
                let mut block = [0u8; 64];
                block.copy_from_slice(&data[offset..offset + 64]);
                self.compress(&block);
                offset += 64;
            }
            if offset < data.len() {
                let rem = data.len() - offset;
                self.buffer[..rem].copy_from_slice(&data[offset..]);
                self.buf_len = rem;
            }
        }

        fn finalize(mut self) -> [u8; 32] {
            let bit_len = self.total_bits;
            self.buffer[self.buf_len] = 0x80;
            self.buf_len += 1;
            if self.buf_len > 56 {
                for b in &mut self.buffer[self.buf_len..] {
                    *b = 0;
                }
                let block = self.buffer;
                self.compress(&block);
                self.buf_len = 0;
            }
            for b in &mut self.buffer[self.buf_len..56] {
                *b = 0;
            }
            self.buffer[56..64].copy_from_slice(&bit_len.to_be_bytes());
            let block = self.buffer;
            self.compress(&block);

            let mut out = [0u8; 32];
            for (i, word) in self.state.iter().enumerate() {
                out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
            }
            out
        }
    }

    let mut file =
        File::open(path).map_err(|e| format_i18n_param("updaterIoFailed", "detail", &e.to_string()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format_i18n_param("updaterIoFailed", "detail", &e.to_string()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

pub(super) fn verify_downloaded_package(
    path: &Path,
    expected_size: Option<u64>,
    expected_digest: Option<&str>,
) -> Result<(), String> {
    let expected_hex = parse_expected_sha256(expected_digest)?;

    let meta = std::fs::metadata(path)
        .map_err(|e| format_i18n_param("updaterIoFailed", "detail", &e.to_string()))?;
    if meta.len() == 0 {
        return Err(format_i18n("updaterEmptyFile"));
    }
    if let Some(size) = expected_size {
        if size > 0 && meta.len() != size {
            return Err(format_i18n("updaterSizeMismatch"));
        }
    }

    let mut file =
        File::open(path).map_err(|e| format_i18n_param("updaterIoFailed", "detail", &e.to_string()))?;
    let mut magic = [0u8; 4];
    file.read_exact(&mut magic)
        .map_err(|e| format_i18n_param("updaterIoFailed", "detail", &e.to_string()))?;
    if &magic[..2] != b"MZ" {
        return Err(format_i18n("updaterInvalidExe"));
    }

    let actual_hex = sha256_file_hex(path)?;
    if actual_hex != expected_hex {
        return Err(format_i18n("updaterShaMismatch"));
    }

    Ok(())
}

pub(super) fn sanitize_asset_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .collect();
    if cleaned.is_empty() {
        "Rondo-setup.exe".to_string()
    } else {
        cleaned
    }
}
