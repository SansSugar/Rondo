fn main() {
    // 声明 vendor C 源码与图标资源依赖监听，防止改动后 Cargo 跳过重编译
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/32x32.png");
    println!("cargo:rerun-if-changed=icons/128x128.png");
    println!("cargo:rerun-if-changed=icons/128x128@2x.png");
    println!("cargo:rerun-if-changed=../vendor/rondo_audio_internal.h");
    println!("cargo:rerun-if-changed=../vendor/miniaudio_impl.c");
    println!("cargo:rerun-if-changed=../vendor/rondo_dsp_node.c");
    println!("cargo:rerun-if-changed=../vendor/rondo_device_enum.c");
    println!("cargo:rerun-if-changed=../vendor/rondo_waveform.c");
    println!("cargo:rerun-if-changed=../vendor/miniaudio.h");
    println!("cargo:rerun-if-changed=../vendor/stb_vorbis.c");

    let mut build = cc::Build::new();
    build
        .file("../vendor/miniaudio_impl.c")
        .file("../vendor/rondo_dsp_node.c")
        .file("../vendor/rondo_device_enum.c")
        .file("../vendor/rondo_waveform.c")
        .include("../vendor")
        .define("MA_NO_ENCODING", None)
        .define("MA_NO_GENERATION", None);

    if cfg!(target_env = "msvc") {
        build
            .flag("/O2")
            .flag("/Oi")
            .flag("/Ot")
            .flag("/Gw");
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
