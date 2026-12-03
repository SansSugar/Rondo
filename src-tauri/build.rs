fn main() {
    // 声明 vendor C 源码依赖监听，防止改动后 Cargo 跳过重编译
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../vendor/miniaudio_impl.c");
    println!("cargo:rerun-if-changed=../vendor/miniaudio.h");
    println!("cargo:rerun-if-changed=../vendor/stb_vorbis.c");

    let mut build = cc::Build::new();
    build
        .file("../vendor/miniaudio_impl.c")
        .include("../vendor")
        .warnings(false)
        .extra_warnings(false);

    if cfg!(target_env = "msvc") {
        build.flag("/O2").flag("/W0");
    }

    build.compile("miniaudio");

    // miniaudio Windows 音频后端（WASAPI/WinMM/COM）依赖的系统库
    #[cfg(target_os = "windows")]
    {
        println!("cargo:rustc-link-lib=winmm");
        println!("cargo:rustc-link-lib=ole32");
        println!("cargo:rustc-link-lib=user32");
        println!("cargo:rustc-link-lib=advapi32");
    }

    tauri_build::build();
}
