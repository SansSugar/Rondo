// Release 构建下隐藏 Windows 控制台窗口，不可移除
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(debug_assertions)]
    {
        // Debug 构建在未自定义环境变量时启用 9888 端口（避开 9222 冲突），供 CDP 工具连接
        if std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").is_err() {
            std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--remote-debugging-port=9888");
        }
    }

    rondo_lib::run();
}
