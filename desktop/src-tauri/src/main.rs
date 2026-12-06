//! Memoca's desktop app (docs/DESKTOP.md): a light shell around the site's
//! quick note, for a Mac and Windows. It stays in the menu bar (the tray,
//! on Windows) with one window, hidden and loaded ahead, which the hotkey,
//! the icon or a hot corner brings out; and Memoca itself in a window of
//! its own, opened from the icon's menu (app_window.rs).
//! The page is the site itself (https://memoca-app.vercel.app/quick);
//! nothing of the app's is bundled here.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod activation;
mod app_window;
mod clipboard;
mod commands;
mod corner;
mod device_unlock;
mod downloads;
mod memory;
#[cfg(target_os = "macos")]
mod previous_app;
mod reminders;
mod screen;
mod settings;
mod shortcut;
mod sign_in;
mod tray;
mod updater;
mod window;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager, RunEvent, Wry};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_deep_link::DeepLinkExt;

/// The keys the windows type with: ⌘C, ⌘V, ⌘Z and the rest are the menu's
/// on a Mac, as are ⌘W (the quick note's put away, Memoca's closed) and ⌘M.
/// ⌘H puts both windows away, as closing them does (the system's own hide
/// would leave Memoca in the Dock and ⌘Tab with no window to show). No 終了
/// here: Memoca quits from the menu bar icon's menu, not by a slip in a
/// window. Not on Windows, where an app's menu is a bar across its window,
/// and the keys work without one.
fn app_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    Menu::with_items(
        app,
        &[
            &Submenu::with_items(
                app,
                "Memoca",
                true,
                &[&MenuItem::with_id(
                    app,
                    "hide-memoca",
                    "Memoca を隠す",
                    true,
                    Some("CmdOrCtrl+H"),
                )?],
            )?,
            &Submenu::with_items(
                app,
                "編集",
                true,
                &[
                    &PredefinedMenuItem::undo(app, Some("取り消す"))?,
                    &PredefinedMenuItem::redo(app, Some("やり直す"))?,
                    &PredefinedMenuItem::separator(app)?,
                    &PredefinedMenuItem::cut(app, Some("カット"))?,
                    &PredefinedMenuItem::copy(app, Some("コピー"))?,
                    &PredefinedMenuItem::paste(app, Some("ペースト"))?,
                    &PredefinedMenuItem::select_all(app, Some("すべてを選択"))?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "ウインドウ",
                true,
                &[
                    &PredefinedMenuItem::minimize(app, Some("しまう"))?,
                    &PredefinedMenuItem::close_window(app, Some("閉じる"))?,
                ],
            )?,
        ],
    )
}

/// What a second launch asks of the one running (Windows): Memoca's own
/// window (--app), the quick note's (launched as the app is), or nothing
/// but its link (memoca://, which only the sign-in uses: a link a site
/// sends brings no window out by itself, see sign_in::on_link).
#[derive(Debug, PartialEq)]
enum Asked {
    App,
    Quick,
    Nothing,
}

fn second_launch(args: &[String]) -> (Vec<url::Url>, Asked) {
    let links: Vec<url::Url> = args
        .iter()
        .skip(1)
        .filter_map(|arg| url::Url::parse(arg).ok())
        .filter(|url| url.scheme() == "memoca")
        .collect();
    let asked = if args.iter().any(|arg| arg == "--app") {
        Asked::App
    } else if links.is_empty() {
        Asked::Quick
    } else {
        Asked::Nothing
    };
    (links, asked)
}

fn main() {
    let builder = tauri::Builder::default()
        // First: a second launch shows this one's window instead (Memoca's
        // own, launched with --app), and hands over the link it was opened with.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            let (links, asked) = second_launch(&args);
            for url in &links {
                sign_in::on_link(app, url);
            }
            match asked {
                Asked::App => app_window::open(app),
                Asked::Quick => window::show(app, window::Place::Cursor),
                Asked::Nothing => {}
            }
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        // Started at login (the menu's ログイン時に起動), hidden.
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Memoca's own window as big and where it was left; the quick
        // note's is put where it is called for (window.rs).
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_denylist(&[window::LABEL])
                .with_state_flags(app_window::KEPT)
                .build(),
        )
        .manage(sign_in::Pending::default())
        .manage(sign_in::Ready::default())
        .manage(sign_in::Taking::default())
        .manage(app_window::Downloads::default());
    #[cfg(target_os = "macos")]
    let builder = builder.menu(app_menu).on_menu_event(|app, event| {
        if event.id().as_ref() == "hide-memoca" {
            window::hide(app);
            app_window::hide(app);
        }
    });
    #[cfg(not(target_os = "macos"))]
    let _ = app_menu;
    let app = builder
        .invoke_handler(tauri::generate_handler![
            commands::hide,
            commands::open_external,
            sign_in::begin_sign_in,
            sign_in::complete_sign_in,
            sign_in::take_sign_in,
            commands::open_app,
            commands::show_quick,
            commands::show_app,
            clipboard::copy_images,
            device_unlock::device_unlock_kind,
            device_unlock::device_unlock_secret,
            reminders::reminders_state,
            reminders::reminders_turn_on,
            reminders::reminders_turn_off,
            reminders::set_reminders,
            shortcut::hotkeys_get,
            shortcut::hotkeys_set,
            shortcut::hotkeys_recording,
            commands::sign_out_app,
            commands::pinned_get,
            commands::pinned_set,
            commands::setting_get,
            commands::setting_set,
        ])
        .setup(|app| {
            // A menu bar app: no Dock icon, and not in ⌘Tab.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            // A build for development pointed at a local site (window::origin)
            // lets that site's pages ask what the release lets Memoca's ask.
            #[cfg(debug_assertions)]
            if !window::origin()
                .as_str()
                .starts_with("https://memoca-app.vercel.app")
            {
                app.add_capability(
                    tauri::ipc::CapabilityBuilder::new("quick-local")
                        .window(window::LABEL)
                        .window(app_window::LABEL)
                        .remote(format!("{}*", window::origin()))
                        .permission("core:window:allow-start-dragging")
                        .permission("allow-hide")
                        .permission("allow-open-external")
                        .permission("allow-begin-sign-in")
                        .permission("allow-complete-sign-in")
                        .permission("allow-take-sign-in")
                        .permission("allow-open-app")
                        .permission("allow-show-quick")
                        .permission("allow-show-app")
                        .permission("allow-copy-images")
                        .permission("allow-device-unlock-kind")
                        .permission("allow-device-unlock-secret")
                        .permission("allow-reminders-state")
                        .permission("allow-reminders-turn-on")
                        .permission("allow-reminders-turn-off")
                        .permission("allow-set-reminders")
                        .permission("allow-hotkeys-get")
                        .permission("allow-hotkeys-set")
                        .permission("allow-hotkeys-recording")
                        .permission("allow-sign-out-app")
                        .permission("allow-pinned-get")
                        .permission("allow-pinned-set")
                        .permission("allow-setting-get")
                        .permission("allow-setting-set"),
                )?;
            }

            // Which app was in use before Memoca, for the keyboard to go
            // back to it with Memoca's own window left out (window.rs).
            #[cfg(target_os = "macos")]
            previous_app::watch();
            clipboard::clear(app.handle());
            let first_run = settings::init(app.handle())?;
            window::create(app.handle())?;
            reminders::start(app.handle());
            tray::create(app.handle())?;
            shortcut::register(app.handle());
            corner::watch(app.handle().clone());

            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    sign_in::on_link(&handle, &url);
                }
            });
            // Started by a link (Windows starts the app with it when it is
            // not running): taken as one that arrives while it is.
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                for url in urls {
                    sign_in::on_link(app.handle(), &url);
                }
            }

            if first_run {
                // A quick note to hand from the moment the computer is on;
                // the menu's ログイン時に起動 takes it off.
                if let Err(error) = app.autolaunch().enable() {
                    eprintln!("Memoca: could not start at login: {error}");
                }
            }
            updater::watch(app.handle().clone());

            // Started by hand for the first time: shown, to sign in. Later
            // it waits, hidden, for the hotkey.
            if first_run && !std::env::args().any(|arg| arg == "--hidden") {
                window::show(app.handle(), window::Place::Cursor);
            }
            if std::env::args().any(|arg| arg == "--app") {
                app_window::open(app.handle());
            }
            // Memoca's own window, made hidden, to come out at once; let go
            // of while memory is short (memory.rs).
            app_window::prepare(app.handle());
            memory::watch(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Memoca");

    app.run(|app, event| {
        // Opened again from Finder or Launchpad while running, or its icon
        // in the Dock clicked: Memoca's own window, if open.
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = event {
            if app_window::is_shown(app) {
                app_window::open(app);
            } else {
                window::show(app, window::Place::Cursor);
            }
        }
        // The quick note's window is hidden, never closed, and Memoca's own
        // closing leaves the app: it goes on until 終了 in the menu bar
        // icon's menu.
        if let RunEvent::ExitRequested {
            code: None, api, ..
        } = event
        {
            api.prevent_exit();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        std::iter::once("memoca.exe")
            .chain(list.iter().copied())
            .map(String::from)
            .collect()
    }

    #[test]
    fn a_second_launch_by_a_link_brings_no_window_out_by_itself() {
        let (links, asked) = second_launch(&args(&["memoca://auth?code=x&state=y"]));
        assert_eq!(links.len(), 1);
        assert_eq!(asked, Asked::Nothing);
        let (links, asked) = second_launch(&args(&["https://example.com/"]));
        assert!(links.is_empty());
        assert_eq!(asked, Asked::Quick);
        assert_eq!(second_launch(&args(&[])).1, Asked::Quick);
        assert_eq!(second_launch(&args(&["--app"])).1, Asked::App);
    }
}
