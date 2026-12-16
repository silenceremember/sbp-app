use crate::{desktop, disconnect, updates, zapret};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{
    AppHandle, Manager, Window, WindowEvent,
    menu::{Menu, MenuEvent, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
};
use tokio::time::timeout;

const ID: &str = "sbp-main";
const OPEN: &str = "sbp-open";
const QUIT: &str = "sbp-quit";
static EXITING: AtomicBool = AtomicBool::new(false);

fn icon() -> tauri::image::Image<'static> {
    tauri::include_image!("icons/32x32.png")
}

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, OPEN, "Открыть SBP App", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, QUIT, "Выйти", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    TrayIconBuilder::with_id(ID)
        .icon(icon())
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(icon_event)
        .on_menu_event(menu_event)
        .build(app)?;
    Ok(())
}

fn icon_event(tray: &TrayIcon, event: TrayIconEvent) {
    if let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        ..
    } = event
    {
        desktop::show_main(tray.app_handle());
    }
}

fn menu_event(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        OPEN => desktop::show_main(app),
        QUIT => exit(app),
        _ => {}
    }
}

pub fn window_event(window: &Window, event: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = event else {
        return;
    };
    if window.label() != "main" {
        return;
    }
    api.prevent_close();
    if EXITING.load(Ordering::Acquire) {
        return;
    }
    let app = window.app_handle();
    // Explorer may have restarted or the icon may never have registered.
    // NIM_MODIFY checks the real shell entry even for icons in the overflow area.
    let available = app
        .tray_by_id(ID)
        .is_some_and(|tray| tray.set_icon(Some(icon())).is_ok());
    if !available || window.hide().is_err() {
        exit(app);
    }
}

fn exit(app: &AppHandle) {
    if EXITING.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Stop only our own Zapret session. A pending launch or a slow tunnel
        // must not hold Windows open indefinitely.
        let _ = timeout(Duration::from_secs(6), zapret::stop_zapret()).await;
        let shutdown = async {
            // install_update checks the saved preference and a verified local
            // package. On success it handles VPN teardown and exit itself.
            if matches!(
                updates::install_update(app.clone(), app.state(), Some(true)).await,
                Ok(true)
            ) {
                return true;
            }
            let _ = disconnect(app.state(), app.clone()).await;
            false
        };
        if !matches!(timeout(Duration::from_secs(12), shutdown).await, Ok(true)) {
            app.exit(0);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AppState, protection::PlatformProtector};
    use sbp_core::storage::Store;
    use std::{sync::Arc, thread, time::Instant};

    fn wait_until(test: impl Fn() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(8);
        while !test() {
            assert!(Instant::now() < deadline, "window transition timed out");
            thread::sleep(Duration::from_millis(40));
        }
    }

    fn transitions(app: &AppHandle) {
        let main = app.get_webview_window("main").unwrap();
        let icon = app.tray_by_id(ID).expect("tray registration");
        let visible = || main.is_visible().unwrap();
        let close = || {
            main.close().unwrap();
            wait_until(|| !visible());
            assert!(!EXITING.load(Ordering::Acquire));
            assert!(app.state::<AppState>().store.lock().unwrap().is_some());
        };
        main.show().unwrap();
        wait_until(visible);
        close();
        icon_event(
            &icon,
            TrayIconEvent::Click {
                id: icon.id().clone(),
                position: Default::default(),
                rect: Default::default(),
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
            },
        );
        wait_until(visible);
        close();
        menu_event(app, MenuEvent { id: OPEN.into() });
        wait_until(visible);
        close();
        menu_event(app, MenuEvent { id: QUIT.into() });
        assert!(EXITING.load(Ordering::Acquire));
    }

    #[test]
    #[ignore = "Requires Explorer and WebView2. Run as the only test in a fresh process."]
    fn native_tray_hide_reopen_and_exit() {
        let temp = tempfile::tempdir().unwrap();
        let mut context = tauri::generate_context!();
        let config = context.config_mut();
        config.identifier.push_str(".traytest");
        let main = &mut config.app.windows[0];
        main.url = tauri::WebviewUrl::External("about:blank".parse().unwrap());
        main.visible = false;
        main.focus = false;
        main.skip_taskbar = true;
        main.x = Some(-10000.0);
        main.y = Some(-10000.0);
        let path = temp.path().join("settings.bin");
        let app = tauri::Builder::default()
            .any_thread()
            .manage(AppState::new(path.clone(), temp.path().join("engines")))
            .manage(updates::Updater::new(temp.path().join("updates")))
            .on_window_event(window_event)
            .setup(move |app| {
                let mut store =
                    Store::open(&path, Arc::new(PlatformProtector::new(app.handle()))).unwrap();
                // A saved preference with no staged update must still let the
                // user reopen the window and finally exit without waiting.
                store.library.settings.updates.install_on_exit = true;
                *app.state::<AppState>().store.lock().unwrap() = Some(store);
                install(app.handle())?;
                Ok(())
            })
            .build(context)
            .unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        let result = app.run_return(move |app, event| {
            if matches!(event, tauri::RunEvent::Ready) {
                let app = app.clone();
                let send = send.clone();
                thread::spawn(move || {
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| transitions(&app)))
                        .is_err()
                    {
                        app.exit(1);
                    } else {
                        send.send(()).unwrap();
                    }
                });
            }
        });
        assert_eq!(result, 0);
        receive.recv_timeout(Duration::from_secs(3)).unwrap();
    }
}
