//! Memoca itself, in a window of its own: the notes, as in the browser, for
//! when the quick note's window is too small. Opened from the menu bar
//! icon's menu (or the tray's), or by a note just saved in the quick note;
//! kept as big and where it was left (tauri-plugin-window-state). While it
//! is out, Memoca is an app in the Dock and in ⌘Tab on a Mac, as any other
//! with a window.
//!
//! Made, hidden, soon after the app starts ([`prepare`]), and hidden, not
//! closed, when closed: out at once when opened, its notes loaded and its
//! vault as it was. Gone only on signing out (and made again on signing
//! in), as what it held was the account's.
//!
//! It is shown as the quick note's is (window.rs): the same site, user
//! agent, bridge and WebView2 arguments, and so the same sign-in. Other
//! sites open in the browser; files the page saves go to Downloads.

use crate::settings::{AppWindow, Store};
use crate::{activation, downloads, sign_in, window};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::{AppHandleExt, StateFlags};
use url::Url;

pub const LABEL: &str = "app";

/// What is kept of the window when it closes: its size and place, and
/// whether it filled the screen.
pub const KEPT: StateFlags = StateFlags::SIZE
    .union(StateFlags::POSITION)
    .union(StateFlags::MAXIMIZED);

/// Memoca's pages but those only the browser goes through to sign the app
/// in (src/app/desktop): /desktop/sign-in and /desktop/handoff. Pages only:
/// not the server's answers (/api), Next's files or the service worker's,
/// nor any file (a name with a dot), nor an address spelled with escapes,
/// none of which the site's own pages have.
fn is_app_page(url: &Url) -> bool {
    let path = url.path();
    let first = path.trim_start_matches('/').split('/').next().unwrap_or("");
    window::is_memoca(url)
        && !matches!(path, "/desktop/sign-in" | "/desktop/handoff")
        && !matches!(first, "api" | "_next" | "serwist")
        && !path.contains(|c| c == '.' || c == '%')
}

fn window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(LABEL)
}

/// Whether a window is this one.
pub fn is_label(label: &str) -> bool {
    label == LABEL
}

/// Whether the window is out (made but hidden is not).
pub fn is_shown(app: &AppHandle) -> bool {
    window(app).is_some_and(|window| window.is_visible().unwrap_or(false))
}

/// How long after the app starts the window is made, hidden: after the
/// quick note's, which is wanted first. MEMOCA_PREPARE_AFTER_MS says
/// otherwise: CI puts it off, to have the window made when it is opened
/// (scripts/check-windows.ps1).
fn prepared_after() -> std::time::Duration {
    std::env::var("MEMOCA_PREPARE_AFTER_MS")
        .ok()
        .and_then(|ms| ms.parse().ok())
        .map(std::time::Duration::from_millis)
        .unwrap_or(std::time::Duration::from_secs(3))
}

/// Makes the window, hidden, on the notes, a moment from now: for it to come
/// out at once when it is opened. (Opened before then, it is made there.)
pub fn prepare(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(prepared_after());
        if window(&app).is_none() {
            make(&app, window::origin().join("/app").unwrap(), false);
        }
    });
}

/// Whether the window is the one in use: on a Mac, the app active, the
/// window its key one and on the desktop shown (one key on another desktop
/// is brought over, not put away unseen); elsewhere, and off the main
/// thread, the window with the focus.
pub fn is_in_use(app: &AppHandle) -> bool {
    let Some(window) = window(app) else {
        return false;
    };
    #[cfg(target_os = "macos")]
    if let Some(seen) = activation::seen(&window) {
        return seen.in_use();
    }
    window.is_focused().unwrap_or(false)
}

/// Opens the window on Memoca's notes, or brings it forward as it is.
pub fn open(app: &AppHandle) {
    quick_note_away(app);
    if let Some(window) = window(app) {
        bring_out(&window);
    } else {
        make_apart(app, window::origin().join("/app").unwrap(), true);
    }
}

/// Opens one of Memoca's pages in the window: a note just saved, from the
/// quick note. A note, in a window already on the notes, is moved to as
/// the page moves to one (src/components/notes/quick-entry.tsx), rather
/// than loaded again, which would close the vault.
pub fn open_at(app: &AppHandle, url: Url) {
    quick_note_away(app);
    let Some(window) = window(app) else {
        make_apart(app, url, true);
        return;
    };
    let note = url
        .query_pairs()
        .find(|(key, _)| key == "n")
        .map(|(_, value)| value.into_owned());
    let on_notes = window
        .url()
        .is_ok_and(|at| window::is_memoca(&at) && at.path().starts_with("/app"));
    match note {
        Some(note) if on_notes && url.path() == "/app" => {
            let message = serde_json::json!({ "type": "memoca:open-note", "noteId": note });
            let _ = window.eval(format!(
                "window.postMessage({message}, window.location.origin)"
            ));
        }
        _ => {
            let _ = window.navigate(url);
        }
    }
    bring_out(&window);
}

/// Sends the window to one of Memoca's pages: made, hidden, there if it is
/// not (signed in, after signing out took it).
pub fn go(app: &AppHandle, url: Url) {
    if let Some(window) = window(app) {
        let _ = window.navigate(url);
    } else {
        make_apart(app, url, false);
    }
}

/// Puts the window away, if out, keeping it as it is for the next time.
pub fn hide(app: &AppHandle) {
    if let Some(window) = window(app) {
        put_away(app, &window);
    }
}

/// Closes the window for good, if made: on signing out, what it holds is
/// the account's. Not made again by memory.rs, as one let go of is.
pub fn discard(app: &AppHandle) {
    LET_GO.store(false, Ordering::SeqCst);
    *PUT_AWAY_AT.lock().unwrap() = None;
    if let Some(window) = window(app) {
        let _ = window.destroy();
    }
}

/// When the window was put away (or made hidden), while it is: None while
/// it is out, or not made.
static PUT_AWAY_AT: Mutex<Option<std::time::Instant>> = Mutex::new(None);

/// Whether the window was let go of for memory (memory.rs), to be made again
/// once there is room: not one gone on signing out.
static LET_GO: AtomicBool = AtomicBool::new(false);

/// How long the window has been put away: None while it is out, or not made.
pub fn put_away_for() -> Option<std::time::Duration> {
    PUT_AWAY_AT.lock().unwrap().map(|at| at.elapsed())
}

/// Whether the window was let go of for memory and not made since.
pub fn was_let_go() -> bool {
    LET_GO.load(Ordering::SeqCst)
}

/// Lets go of the window, put away, for the memory its page holds (see
/// memory.rs): made again when it is opened, or once there is room.
pub fn let_go(app: &AppHandle) {
    let Some(window) = window(app) else {
        return;
    };
    if window.is_visible().unwrap_or(true) || MAKING.load(Ordering::SeqCst) {
        return;
    }
    LET_GO.store(true, Ordering::SeqCst);
    *PUT_AWAY_AT.lock().unwrap() = None;
    let _ = window.destroy();
}

/// Makes the window again, hidden, on the notes, once memory allows (see
/// memory.rs): to come out at once again. Here: off the main thread.
pub fn make_again(app: &AppHandle) {
    if window(app).is_none() && LET_GO.load(Ordering::SeqCst) {
        make(app, window::origin().join("/app").unwrap(), false);
    }
}

/// The quick note, out and not pinned, is put away before this window
/// comes over it: made key over it, this window would have the quick note
/// put away as a click on another app does (window.rs), which on a Mac
/// hides the whole app, this window with it. The quick note's own 「Memoca
/// を開く」 does the same (commands::show_app).
#[cfg(target_os = "macos")]
fn quick_note_away(app: &AppHandle) {
    if !app.state::<crate::settings::Store>().get().pinned {
        window::put_away(app);
    }
}

#[cfg(not(target_os = "macos"))]
fn quick_note_away(_app: &AppHandle) {}

fn bring_out(window: &WebviewWindow) {
    *PUT_AWAY_AT.lock().unwrap() = None;
    // On a Mac, an app in the Dock and ⌘Tab while it is out, made active
    // and looked at again after (activation.rs): being made active is only
    // asked for, and may be refused.
    #[cfg(target_os = "macos")]
    activation::bring_out(window);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window.unminimize();
        let _ = window.show();
        window::focus(window);
    }
}

/// Whether the settings keep the window above the others.
fn on_top(app: &AppHandle) -> bool {
    app.state::<Store>().get().app_window() == AppWindow::OnTop
}

/// Keeps the window above the others, or not, as the settings now say
/// (tray::set_switch): at once, out or put away.
pub fn keep_on_top(app: &AppHandle) {
    if let Some(window) = window(app) {
        let _ = window.set_always_on_top(on_top(app));
    }
}

/// Whether the window is out where it is seen: on a Mac, shown on the
/// desktop (Space) in use, the app not hidden; elsewhere, shown. Here: on
/// the main thread, for a Mac.
pub fn is_out_here(app: &AppHandle) -> bool {
    let Some(window) = window(app) else {
        return false;
    };
    #[cfg(target_os = "macos")]
    if let Some(seen) = activation::seen(&window) {
        return seen.visible && seen.on_active_space && !seen.app_hidden && !seen.minimized;
    }
    window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false)
}

/// Whether the hotkey puts the window away: in use; or pinned on top and
/// out where it is seen, though another app is in use (one press, as the
/// quick note pinned: not one to make it the one in use and another to
/// put it away). One out on another desktop, or left behind, is brought.
pub fn hotkey_hides(in_use: bool, on_top: bool, out_here: bool) -> bool {
    in_use || (on_top && out_here)
}

/// When the window last lost the keyboard, while it has not had it back:
/// None while it has it, or since it was made.
static ASIDE_SINCE: Mutex<Option<std::time::Instant>> = Mutex::new(None);

/// How long the window, pinned on top, is to have been left aside, another
/// app in use, before a new version of the app is put in under it: long
/// enough not to take it from someone going back and forth between it and
/// another app, as such a window is used (memory.rs waits as long).
const LEFT_FOR: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Whether the window is out pinned on top and has been left there a while,
/// another app in use: a new version of the app is put in then (updater.rs),
/// as for the quick note pinned, rather than waited for as long as it stays
/// out, which may be all day. Here: on the main thread, where a Mac says
/// which app is in use.
pub fn is_left_on_top(app: &AppHandle) -> bool {
    let aside_for = ASIDE_SINCE.lock().unwrap().map(|at| at.elapsed());
    left_on_top(
        is_shown(app),
        on_top(app),
        // Asked only of one out on top: the rest is moot otherwise.
        is_shown(app) && on_top(app) && another_app_in_use(app),
        aside_for,
    )
}

fn left_on_top(
    shown: bool,
    on_top: bool,
    another_app_in_use: bool,
    aside_for: Option<std::time::Duration>,
) -> bool {
    shown && on_top && another_app_in_use && aside_for.is_some_and(|aside| aside >= LEFT_FOR)
}

/// How long after the window loses the keyboard it is looked at: for the
/// system to settle which app (and window) has it.
const SETTLE: std::time::Duration = std::time::Duration::from_millis(150);

/// The window, not pinned, has lost the keyboard: put away a moment later
/// if another app has it, not if Memoca still does (the quick note brought
/// out over it, the files to choose from, a panel of the page's), nor if it
/// is the one in use again by then.
fn after_focus_lost(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(SETTLE);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let Some(window) = window(&handle) else {
                return;
            };
            // Not for Touch ID or Windows Hello in front, opening the vault
            // (device_unlock.rs): that is not another app clicked.
            if handle.state::<Store>().get().app_pinned
                || !window.is_visible().unwrap_or(false)
                || window.is_focused().unwrap_or(true)
                || crate::device_unlock::is_asking()
            {
                return;
            }
            if another_app_in_use(&handle) {
                put_away(&handle, &window);
            }
        });
    });
}

/// Whether another app has the keyboard: on a Mac, Memoca no longer the
/// active app (its panels and the quick note are Memoca's). Here: on the
/// main thread.
#[cfg(target_os = "macos")]
fn another_app_in_use(_app: &AppHandle) -> bool {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    let Some(mtm) = MainThreadMarker::new() else {
        return false;
    };
    !NSApplication::sharedApplication(mtm).isActive()
}

/// Whether another app has the keyboard: on Windows, the window in front
/// neither Memoca's nor one of its own (the files to choose from, which
/// WebView2 shows from a process of its own, are owned by Memoca's window).
#[cfg(target_os = "windows")]
fn another_app_in_use(_app: &AppHandle) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindow, GetWindowThreadProcessId, GW_OWNER,
    };
    let ours = std::process::id();
    // SAFETY: plain reads of the system's state, no pointers kept.
    unsafe {
        let front = GetForegroundWindow();
        if front.is_null() {
            return true;
        }
        let process = |hwnd| {
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, &mut pid);
            pid
        };
        if process(front) == ours {
            return false;
        }
        let owner = GetWindow(front, GW_OWNER);
        owner.is_null() || process(owner) != ours
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn another_app_in_use(_app: &AppHandle) -> bool {
    true
}

/// Hides the window, as closing it does: its size and place kept, the menu
/// bar alone again on a Mac, and the page told (to load a new version of
/// the site out of sight, as the quick note's does).
fn put_away(app: &AppHandle, window: &WebviewWindow) {
    if !window.is_visible().unwrap_or(false) {
        return;
    }
    // Any look of a bringing out under way is over (activation.rs).
    activation::begin();
    let _ = app.save_window_state(KEPT);
    let _ = window.hide();
    *PUT_AWAY_AT.lock().unwrap() = Some(std::time::Instant::now());
    #[cfg(target_os = "macos")]
    {
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
        // The keyboard back to the app in use before, unless the quick note
        // is out and wants it.
        if !window::is_out(app) {
            let _ = app.hide();
        }
    }
    let _ = window.eval("window.dispatchEvent(new Event('memoca-shell-hidden'))");
}

/// Where each file the page saves is going: a Mac does not say once it is
/// there (tauri's DownloadEvent::Finished).
#[derive(Default)]
pub struct Downloads(Mutex<HashMap<String, PathBuf>>);

/// Whether the window is being made: asked for again meanwhile, it is not
/// made twice.
static MAKING: AtomicBool = AtomicBool::new(false);

/// What was asked of the window while it was being made, the last of it:
/// done once it is. Dropped, a 「Memoca を開く」 pressed while the hidden
/// window was still being made at start showed nothing.
static WANTED: Mutex<Option<(Url, bool)>> = Mutex::new(None);

/// Makes the window, on a thread of its own. On Windows, a window made on
/// the main thread from within a command the page sent, a menu's choice or
/// another event's handler never gets its WebView2, and the whole app
/// stops (tauri's known issue): the quick note's ×, Esc and the menu with
/// it. 0.4.1 did, from 「Memoca を開く」.
fn make_apart(app: &AppHandle, url: Url, shown: bool) {
    let app = app.clone();
    std::thread::spawn(move || make(&app, url, shown));
}

/// Makes the window, here: on a thread other than the main one.
fn make(app: &AppHandle, url: Url, shown: bool) {
    if MAKING.swap(true, Ordering::SeqCst) {
        *WANTED.lock().unwrap() = Some((url, shown));
        return;
    }
    let made = url.clone();
    if window(app).is_none() {
        // Made again (opened, or memory allows): no longer let go of.
        LET_GO.store(false, Ordering::SeqCst);
        if let Err(error) = create(app, url, shown) {
            eprintln!("Memoca: could not make its window: {error}");
        }
    }
    MAKING.store(false, Ordering::SeqCst);
    let wanted = WANTED.lock().unwrap().take();
    if let (Some((url, shown)), Some(window)) = (wanted, window(app)) {
        match after_making(&made, &url, shown) {
            AfterMaking::BringOut => bring_out(&window),
            AfterMaking::Open => open_at(app, url),
            AfterMaking::Go => {
                let _ = window.navigate(url);
            }
            AfterMaking::Nothing => {}
        }
    }
}

/// What a request that came while the window was being made on `made`
/// still needs, now that it is.
#[derive(Debug, PartialEq)]
enum AfterMaking {
    /// Only to be brought out: it is on the page asked for.
    BringOut,
    /// Brought out on another page, or a note.
    Open,
    /// Sent to another page, hidden as it is.
    Go,
    /// Hidden, on the page asked for, as it was made.
    Nothing,
}

fn after_making(made: &Url, url: &Url, shown: bool) -> AfterMaking {
    match (shown, url == made) {
        (true, true) => AfterMaking::BringOut,
        (true, false) => AfterMaking::Open,
        (false, false) => AfterMaking::Go,
        (false, true) => AfterMaking::Nothing,
    }
}

/// Makes the window on `url`, brought out if `shown`, else left hidden.
fn create(app: &AppHandle, url: Url, shown: bool) -> tauri::Result<()> {
    let (guard, opener, saver, handle) = (app.clone(), app.clone(), app.clone(), app.clone());
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
        .title("Memoca")
        .inner_size(1180.0, 800.0)
        .min_inner_size(480.0, 400.0)
        .center()
        // Shown once the plugin has put it where it was left.
        .visible(false)
        // Kept running, if slowed, while put away, as the quick note's is
        // (window.rs): changes from other devices still come in.
        .background_throttling(BackgroundThrottlingPolicy::Throttle)
        .user_agent(&window::user_agent())
        .initialization_script(window::bridge())
        .initialization_script(window::stay_home(&window::origin().join("/app").unwrap()))
        // The page's own: files dropped into a note, blocks dragged in it.
        .disable_drag_drop_handler()
        // A click on the window while another app is in use reaches the page
        // as well as making Memoca active: the folder clicked opens. (On a
        // Mac, WebKit lets such a click through only on a scrollbar.)
        .accept_first_mouse(true)
        // Pinned on top, as the quick note's is (settings.rs): made so again
        // when made again (for memory, on signing in).
        .always_on_top(on_top(app))
        .on_navigation(move |url| {
            sign_in::on_navigation(&guard, LABEL, url);
            if is_app_page(url) {
                return true;
            }
            window::open_outside(&guard, url);
            false
        })
        // A link opened in a new window (target=_blank, window.open) goes
        // to the browser.
        .on_new_window(move |url, _| {
            window::open_outside(&opener, &url);
            NewWindowResponse::Deny
        })
        .on_permission_request(|_, kind| window::permission(kind))
        .on_download(move |_, event| saved(&saver, event));
    #[cfg(target_os = "windows")]
    let builder = builder.additional_browser_args(&window::browser_args());
    let window = builder.build()?;

    #[cfg(target_os = "windows")]
    {
        let plain = window.clone();
        let _ = app.run_on_main_thread(move || window::without_alt_menu(&plain));
    }

    let closing = window.clone();
    window.on_window_event(move |event| match event {
        // Closed (its button, ⌘W, Alt+F4): hidden, to come out again at once.
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            put_away(&handle, &closing);
        }
        WindowEvent::Focused(focused) => {
            // Since when it has been left aside (updater.rs waits for that).
            {
                let mut since = ASIDE_SINCE.lock().unwrap();
                if *focused {
                    *since = None;
                } else {
                    since.get_or_insert_with(std::time::Instant::now);
                }
            }
            // Another app clicked, not pinned: put away, as the quick note is.
            if !focused && !handle.state::<Store>().get().app_pinned {
                after_focus_lost(&handle);
            }
        }
        WindowEvent::Destroyed => {
            *ASIDE_SINCE.lock().unwrap() = None;
            // Kept now, not only when the app quits: an update starts it again.
            let _ = handle.save_window_state(KEPT);
            // Let go of for memory, put away already: the menu bar alone
            // already, and the quick note, maybe being brought out just
            // then, left to it.
            if LET_GO.load(Ordering::SeqCst) {
                return;
            }
            activation::begin();
            // Back to the menu bar alone.
            #[cfg(target_os = "macos")]
            let _ = handle.set_activation_policy(tauri::ActivationPolicy::Accessory);
        }
        _ => {}
    });
    if shown {
        bring_out(&window);
    } else {
        // Hidden from the first: put away since now (see memory.rs).
        *PUT_AWAY_AT.lock().unwrap() = Some(std::time::Instant::now());
    }
    Ok(())
}

/// A file the page saves (a note as PDF, an attachment): only one a Memoca
/// page made, or at one of Memoca's addresses; into Downloads, under a name
/// of its own there, numbered if one is there already (downloads.rs);
/// marked as from the internet once it is, and shown there.
fn saved(app: &AppHandle, event: DownloadEvent<'_>) -> bool {
    let downloads = app.state::<Downloads>();
    match event {
        DownloadEvent::Requested { url, destination } => {
            if !downloads::may_save(&url) {
                return false;
            }
            let Ok(dir) = app.path().download_dir() else {
                return false;
            };
            *destination = downloads::place_in(&dir, destination);
            downloads
                .0
                .lock()
                .unwrap()
                .insert(url.to_string(), destination.clone());
        }
        DownloadEvent::Finished { url, path, success } => {
            let going = downloads.0.lock().unwrap().remove(url.as_str());
            if let (true, Some(path)) = (success, path.or(going)) {
                downloads::mark_from_internet(&path);
                let _ = app.opener().reveal_item_in_dir(path);
            }
        }
        _ => {}
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(path: &str) -> Url {
        window::origin().join(path).unwrap()
    }

    #[test]
    fn shows_memocas_pages_but_the_browsers_own() {
        assert!(is_app_page(&page("/app")));
        assert!(is_app_page(&page("/app?n=abc")));
        assert!(is_app_page(&page("/sign-in?next=%2Fapp")));
        assert!(is_app_page(&page("/desktop/complete?to=app")));
        assert!(is_app_page(&page("/quick")));
        assert!(!is_app_page(&page("/desktop/sign-in")));
        assert!(!is_app_page(&page("/desktop/handoff")));
        for not_a_page in [
            "/api/auth/error",
            "/api",
            "/_next/static/chunks/x.js",
            "/serwist/sw.js",
            "/manifest.webmanifest",
            "/icons/x.png",
            "/%61pi/auth/error",
            "/app/%2e%2e/api",
        ] {
            assert!(!is_app_page(&page(not_a_page)), "{not_a_page}");
        }
        assert!(!is_app_page(
            &Url::parse("blob:https://memoca-app.vercel.app/5f1c").unwrap()
        ));
        assert!(!is_app_page(
            &Url::parse("https://accounts.google.com/").unwrap()
        ));
        assert!(!is_app_page(
            &Url::parse("https://example.com/app").unwrap()
        ));
    }

    #[test]
    fn the_hotkey_puts_away_the_window_in_use_or_pinned_on_top_at_one_press() {
        assert!(hotkey_hides(true, false, true));
        // On top, out here, another app in use: away at once.
        assert!(hotkey_hides(false, true, true));
        // Left behind, or on another desktop: brought out.
        assert!(!hotkey_hides(false, false, true));
        assert!(!hotkey_hides(false, true, false));
    }

    #[test]
    fn a_new_version_goes_in_under_the_window_only_left_on_top_a_while() {
        let minute = std::time::Duration::from_secs(60);
        assert!(left_on_top(true, true, true, Some(10 * minute)));
        // Back and forth with another app: not yet.
        assert!(!left_on_top(true, true, true, Some(9 * minute)));
        assert!(!left_on_top(true, true, true, None));
        // Memoca still in use (the quick note, a panel of its own): waited for.
        assert!(!left_on_top(true, true, false, Some(60 * minute)));
        // Left behind other windows, or not out: as before.
        assert!(!left_on_top(true, false, true, Some(60 * minute)));
        assert!(!left_on_top(false, true, true, Some(60 * minute)));
    }

    #[test]
    fn a_request_made_while_the_window_was_being_made_is_done_after() {
        let app = page("/app");
        assert_eq!(after_making(&app, &app, true), AfterMaking::BringOut);
        assert_eq!(
            after_making(&app, &page("/app?n=abc"), true),
            AfterMaking::Open
        );
        assert_eq!(
            after_making(&app, &page("/sign-in"), false),
            AfterMaking::Go
        );
        assert_eq!(after_making(&app, &app, false), AfterMaking::Nothing);
    }
}
