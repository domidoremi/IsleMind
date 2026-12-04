#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

#[cfg(not(windows))]
fn main() {
    eprintln!("The tray owner is Windows-only. Use desktop-link-bridge for offline Linux tests.");
}

#[cfg(windows)]
mod windows {
    use anyhow::{ensure, Context, Result};
    use desktop_link_bridge::admin;
    use serde_json::Value;
    use std::{
        collections::HashMap,
        path::PathBuf,
        process::{Child, Command},
        sync::Mutex,
    };
    use tauri::{
        menu::{Menu, MenuItem},
        tray::TrayIconBuilder,
        Manager,
    };

    struct Desktop {
        data: PathBuf,
        child: Mutex<Child>,
    }
    impl Drop for Desktop {
        fn drop(&mut self) {
            if let Ok(child) = self.child.get_mut() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    #[tauri::command]
    async fn desktop_action(
        action: Value,
        state: tauri::State<'_, Desktop>,
    ) -> std::result::Result<Value, String> {
        let bytes = serde_json::to_vec(&action).map_err(|_| "Invalid action")?;
        if bytes.len() > 65536 || serde_json::from_slice::<admin::LocalAction>(&bytes).is_err() {
            return Err("Invalid desktop action".into());
        }
        admin::request(&state.data, action)
            .await
            .map_err(|_| "Desktop action was not confirmed".into())
    }
    fn settings(app: &tauri::AppHandle) -> tauri::Result<()> {
        if let Some(window) = app.get_webview_window("settings") {
            window.show()?;
            window.set_focus()?;
            return Ok(());
        }
        tauri::WebviewWindowBuilder::new(
            app,
            "settings",
            tauri::WebviewUrl::App("index.html".into()),
        )
        .title("IsleMind · 电脑 Agent 设置")
        .inner_size(800., 720.)
        .min_inner_size(480., 480.)
        .on_navigation(|url| {
            (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                || (matches!(url.scheme(), "http" | "https")
                    && url.host_str() == Some("tauri.localhost"))
        })
        .build()?;
        Ok(())
    }
    pub fn run() -> Result<()> {
        let mut args = std::env::args().skip(1);
        let mut values = HashMap::new();
        while let Some(k) = args.next() {
            ensure!(
                k.starts_with("--") && !values.contains_key(&k),
                "CLI argument"
            );
            let v = if k == "--offline-test" || k == "--settings" {
                "true".into()
            } else {
                args.next().context("CLI value")?
            };
            values.insert(k, v);
        }
        let path = |k: &str| -> Result<PathBuf> {
            Ok(PathBuf::from(values.get(k).context("required CLI path")?))
        };
        let bridge = std::fs::canonicalize(path("--bridge")?)?;
        let config = std::fs::canonicalize(path("--config")?)?;
        let data = path("--data")?;
        std::fs::create_dir_all(&data)?;
        let data = std::fs::canonicalize(data)?;
        let _job = desktop_link_adapter::supervision::ManagedJob::join_current_process()?;
        let mut command = Command::new(bridge);
        command
            .arg("serve")
            .arg("--config")
            .arg(config)
            .arg("--data")
            .arg(&data);
        if let Some(listen) = values.get("--listen") {
            command.arg("--listen").arg(listen);
        }
        if values.contains_key("--offline-test") {
            command.arg("--offline-test");
        }
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        let child = command.spawn()?;
        let open_settings = values.contains_key("--settings");
        tauri::Builder::default()
            .manage(Desktop {
                data,
                child: Mutex::new(child),
            })
            .invoke_handler(tauri::generate_handler![desktop_action])
            .setup(move |app| {
                let open =
                    MenuItem::with_id(app, "settings", "电脑 Agent 设置", true, None::<&str>)?;
                let quit =
                    MenuItem::with_id(app, "quit", "退出 Bridge 并停止子进程", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&open, &quit])?;
                let mut rgba = vec![0; 32 * 32 * 4];
                for y in 0..32 {
                    for x in 0..32 {
                        let i = (y * 32 + x) * 4;
                        rgba[i..i + 4].copy_from_slice(&[
                            36,
                            162,
                            143,
                            if (x as i32 - 16).pow(2) + (y as i32 - 16).pow(2) < 196 {
                                255
                            } else {
                                0
                            },
                        ]);
                    }
                }
                TrayIconBuilder::with_id("bridge")
                    .tooltip("IsleMind Agent Bridge · 内部离线版")
                    .icon(tauri::image::Image::new_owned(rgba, 32, 32))
                    .menu(&menu)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "settings" => {
                            let _ = settings(app);
                        }
                        "quit" => app.exit(0),
                        _ => {}
                    })
                    .build(app)?;
                if open_settings {
                    settings(app.handle())?;
                }
                Ok(())
            })
            .build(tauri::generate_context!())?
            .run_return(|_, event| {
                if let tauri::RunEvent::ExitRequested {
                    code: None, api, ..
                } = event
                {
                    api.prevent_exit();
                }
            });
        Ok(())
    }
}
#[cfg(windows)]
fn main() {
    if windows::run().is_err() {
        std::process::exit(1);
    }
}
