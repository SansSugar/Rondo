use super::security::{
    is_allowed_external_url, parse_expected_sha256, sha256_file_hex, validate_download_url,
    validate_download_url_obj, verify_downloaded_package,
};
use super::*;

#[test]
fn test_version_comparison() {
    assert!(is_newer_version("v3.0.1", "3.0.0"));
    assert!(is_newer_version("3.1.0", "3.0.9"));
    assert!(is_newer_version("4.0.0", "3.9.9"));
    assert!(is_newer_version("3.0.0", "3.0.0-rc.1"));
    assert!(!is_newer_version("3.0.0", "3.0.0"));
    assert!(!is_newer_version("v2.9.9", "3.0.0"));
    assert!(!is_newer_version("3.0.0-beta.1", "3.0.0"));
}

#[test]
fn test_url_allowlists_and_redirect_guard() {
    let ok_repo = reqwest::Url::parse("https://github.com/SansSugar/Rondo").unwrap();
    let ok_issues = reqwest::Url::parse("https://github.com/SansSugar/Rondo/issues").unwrap();
    let bad_other = reqwest::Url::parse("https://github.com/someone/else").unwrap();
    let bad_scheme = reqwest::Url::parse("http://github.com/SansSugar/Rondo").unwrap();
    assert!(is_allowed_external_url(&ok_repo));
    assert!(is_allowed_external_url(&ok_issues));
    assert!(!is_allowed_external_url(&bad_other));
    assert!(!is_allowed_external_url(&bad_scheme));

    assert!(validate_download_url(
        "https://github.com/SansSugar/Rondo/releases/download/v3.1.0/Rondo_3.1.0_x64-setup.exe"
    )
    .is_ok());
    assert!(validate_download_url(
        "https://objects.githubusercontent.com/github-production-release-asset/foo"
    )
    .is_ok());
    // 非本仓库 releases/download 路径的 github.com 链接必须拒绝
    assert!(validate_download_url(
        "https://github.com/attacker/evil/releases/download/v1.0.0/setup.exe"
    )
    .is_err());
    assert!(validate_download_url("https://github.com/SansSugar/Rondo/raw/main/foo.exe").is_err());
    assert!(validate_download_url("https://evil.example.com/Rondo.exe").is_err());
    assert!(validate_download_url("https://user:pass@objects.githubusercontent.com/a").is_err());

    let bad_redirect = reqwest::Url::parse("https://evil.example.com/payload.exe").unwrap();
    assert!(validate_download_url_obj(&bad_redirect).is_err());
}

#[test]
fn test_select_release_asset_by_mode() {
    let assets = vec![
        GitHubAsset {
            name: "Rondo_3.1.0_x64-setup.exe".to_string(),
            size: 100,
            browser_download_url:
                "https://github.com/SansSugar/Rondo/releases/download/v3.1.0/Rondo_3.1.0_x64-setup.exe"
                    .to_string(),
            digest: None,
        },
        GitHubAsset {
            name: "Rondo_3.1.0_x64-portable.zip".to_string(),
            size: 80,
            browser_download_url:
                "https://github.com/SansSugar/Rondo/releases/download/v3.1.0/Rondo_3.1.0_x64-portable.zip"
                    .to_string(),
            digest: None,
        },
    ];
    assert_eq!(
        select_release_asset(&assets, false).map(|a| a.name.as_str()),
        Some("Rondo_3.1.0_x64-setup.exe")
    );
    assert_eq!(
        select_release_asset(&assets, true).map(|a| a.name.as_str()),
        Some("Rondo_3.1.0_x64-setup.exe")
    );
}

#[test]
fn test_sha256_fail_closed_and_verification() {
    let dir = std::env::temp_dir();
    let path = dir.join(format!("rondo_sha256_test_{}.bin", std::process::id()));
    std::fs::write(&path, b"abc").unwrap();
    let hex = sha256_file_hex(&path).unwrap();
    let _ = std::fs::remove_file(&path);
    assert_eq!(
        hex,
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );

    // 摘要解析 Fail-Closed 测试
    assert!(parse_expected_sha256(None).is_err());
    assert!(parse_expected_sha256(Some("")).is_err());
    assert!(parse_expected_sha256(Some("md5:ba7816bf")).is_err());
    assert!(parse_expected_sha256(Some("sha256:short")).is_err());
    assert!(parse_expected_sha256(Some(&format!("sha256:{}", "z".repeat(64)))).is_err());
    assert_eq!(
        parse_expected_sha256(Some(&format!("SHA256:{}", hex.to_uppercase()))).unwrap(),
        hex
    );

    // 完整包校验测试（MZ 头 + 强制 SHA-256）
    let exe_path = dir.join(format!("rondo_verify_pkg_{}.exe", std::process::id()));
    std::fs::write(&exe_path, b"MZ\x90\x00test-payload").unwrap();
    let exe_hex = sha256_file_hex(&exe_path).unwrap();

    assert!(verify_downloaded_package(&exe_path, None, None).is_err());
    assert!(verify_downloaded_package(&exe_path, None, Some("sha256:invalid")).is_err());
    assert!(
        verify_downloaded_package(&exe_path, None, Some(&format!("sha256:{}", "0".repeat(64))))
            .is_err()
    );
    assert!(verify_downloaded_package(
        &exe_path,
        Some(16),
        Some(&format!("SHA256:{exe_hex}"))
    )
    .is_ok());

    let _ = std::fs::remove_file(&exe_path);
}
