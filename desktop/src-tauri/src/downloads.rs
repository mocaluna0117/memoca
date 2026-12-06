//! Files Memoca's own window saves (app_window.rs): a note as PDF, a note's
//! attachment. Only one a Memoca page made itself (blob:) or one of
//! Memoca's own addresses; into Downloads, under a name of its own there;
//! and marked as from the internet, as a browser marks what it saves, so
//! that the system asks before opening anything in it that could run.

use crate::{clipboard, window};
use std::path::{Path, PathBuf};
use url::Url;

/// Whether the window may save what is at `url`: a file a Memoca page made,
/// or one of Memoca's own addresses. No other site's.
pub fn may_save(url: &Url) -> bool {
    window::is_memoca(url) || window::is_memocas_blob(url)
}

/// Kinds of file that run, or open what they point at, at a double click,
/// with no word from the system: saved with .txt after their name, to be
/// read, not run. (Apps and installers keep theirs: the system asks before
/// opening one from the internet.)
const RUNS: &[&str] = &[
    // On a Mac.
    "command",
    "terminal",
    "tool",
    "webloc",
    "inetloc",
    "fileloc",
    "scpt",
    "scptd",
    "applescript",
    "workflow",
    "action",
    "definition",
    // On Windows.
    "lnk",
    "url",
    "scf",
    "hta",
    "bat",
    "cmd",
    "vbs",
    "vbe",
    "js",
    "jse",
    "wsf",
    "wsh",
    "ps1",
    "psm1",
    "msc",
    "reg",
    "cpl",
    "pif",
    "scr",
    "com",
    "appref-ms",
    "library-ms",
    "settingcontent-ms",
    "search-ms",
    "searchconnector-ms",
];

/// The name a file is saved under: the last part of the one it came with
/// (no folder, so nothing outside Downloads), with nothing Windows refuses,
/// nothing unseen and no dot or space at either end (nothing hidden); with
/// .txt after one that would run; "download" if nothing is left.
pub fn safe_name(wanted: &Path) -> String {
    let last = wanted
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let kept: String = last
        .chars()
        .filter(|c| {
            !c.is_control()
                && !clipboard::is_invisible(*c)
                && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
        .collect();
    let kept = kept.trim_matches(|c: char| c == '.' || c.is_whitespace());
    let name: String = if kept.is_empty() {
        "download".into()
    } else {
        kept.chars().take(120).collect()
    };
    let runs = name
        .rsplit_once('.')
        .is_some_and(|(_, ext)| RUNS.contains(&ext.to_ascii_lowercase().as_str()));
    if runs {
        format!("{name}.txt")
    } else {
        name
    }
}

/// Where a file is saved: in `dir` (Downloads), under its safe name,
/// numbered as a browser numbers one when that name is taken.
pub fn place_in(dir: &Path, wanted: &Path) -> PathBuf {
    let name = safe_name(wanted);
    let (stem, ext) = match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => (stem.to_string(), format!(".{ext}")),
        _ => (name.clone(), String::new()),
    };
    let mut place = dir.join(&name);
    let mut count = 1;
    while place.exists() {
        place = dir.join(format!("{stem} ({count}){ext}"));
        count += 1;
    }
    place
}

/// Marks a saved file as from the internet, as a browser does: on a Mac its
/// quarantine (Gatekeeper then asks before an app or script in it opens);
/// on Windows its zone (the Mark of the Web). Whether it was marked.
pub fn mark_from_internet(path: &Path) -> bool {
    platform::mark(path)
}

#[cfg(target_os = "macos")]
mod platform {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    const QUARANTINE: &str = "com.apple.quarantine";

    pub fn mark(path: &Path) -> bool {
        let seconds = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|since| since.as_secs())
            .unwrap_or(0);
        // As a browser writes it: downloaded, when, by whom.
        let value = format!("0083;{seconds:08x};Memoca;");
        let (Ok(file), Ok(name)) = (
            CString::new(path.as_os_str().as_bytes()),
            CString::new(QUARANTINE),
        ) else {
            return false;
        };
        // SAFETY: both names are NUL-terminated C strings that outlive the
        // call, and the value is read for its length only.
        let done = unsafe {
            libc::setxattr(
                file.as_ptr(),
                name.as_ptr(),
                value.as_ptr().cast(),
                value.len(),
                0,
                0,
            )
        };
        done == 0
    }

    #[cfg(test)]
    pub fn read(path: &Path) -> Option<String> {
        let file = CString::new(path.as_os_str().as_bytes()).ok()?;
        let name = CString::new(QUARANTINE).ok()?;
        let mut buffer = vec![0u8; 256];
        // SAFETY: as in mark, the buffer as long as it says.
        let read = unsafe {
            libc::getxattr(
                file.as_ptr(),
                name.as_ptr(),
                buffer.as_mut_ptr().cast(),
                buffer.len(),
                0,
                0,
            )
        };
        if read < 0 {
            return None;
        }
        buffer.truncate(read as usize);
        String::from_utf8(buffer).ok()
    }
}

#[cfg(windows)]
mod platform {
    use std::path::Path;

    pub fn mark(path: &Path) -> bool {
        // The zone a file came from, in a stream of its own beside it:
        // 3, the internet.
        let mut stream = path.as_os_str().to_owned();
        stream.push(":Zone.Identifier");
        std::fs::write(stream, "[ZoneTransfer]\r\nZoneId=3\r\n").is_ok()
    }

    #[cfg(test)]
    pub fn read(path: &Path) -> Option<String> {
        let mut stream = path.as_os_str().to_owned();
        stream.push(":Zone.Identifier");
        std::fs::read_to_string(stream).ok()
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod platform {
    use std::path::Path;

    pub fn mark(_path: &Path) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "memoca-downloads-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn only_memocas_pages_and_its_own_files_are_saved() {
        let url = |address: &str| Url::parse(address).unwrap();
        assert!(may_save(&url("blob:https://memoca-app.vercel.app/5f1c")));
        assert!(may_save(&url("https://memoca-app.vercel.app/x")));
        assert!(!may_save(&url("https://example.com/a.zip")));
        assert!(!may_save(&url("blob:https://example.com/5f1c")));
        assert!(!may_save(&url("data:text/plain,x")));
    }

    #[test]
    fn a_name_cannot_leave_downloads_hide_or_run() {
        let downloads = Path::new("/Users/me/Downloads");
        let name = |wanted: &str| safe_name(&downloads.join(wanted));
        assert_eq!(name("見積書.pdf"), "見積書.pdf");
        assert_eq!(name("../../Library/LaunchAgents/x.plist"), "x.plist");
        assert_eq!(name("/etc/passwd"), "passwd");
        assert_eq!(name(".zshrc"), "zshrc");
        assert_eq!(name("請求書\u{202E}fdp.command"), "請求書fdp.command.txt");
        assert_eq!(name("Setup.LNK"), "Setup.LNK.txt");
        assert_eq!(name("installer.dmg"), "installer.dmg");
        assert_eq!(name(".."), "download");
        assert_eq!(name("a|b*c?\"<>.txt"), "abc.txt");
        // On Windows "a:" is a drive, and goes with the folder.
        #[cfg(not(windows))]
        assert_eq!(name("a:b*c?.txt"), "abc.txt");
    }

    #[test]
    fn a_name_taken_is_numbered() {
        let dir = scratch("numbered");
        assert_eq!(place_in(&dir, Path::new("x/メモ.pdf")), dir.join("メモ.pdf"));
        std::fs::write(dir.join("メモ.pdf"), "").unwrap();
        assert_eq!(place_in(&dir, Path::new("メモ.pdf")), dir.join("メモ (1).pdf"));
        std::fs::write(dir.join("メモ (1).pdf"), "").unwrap();
        assert_eq!(place_in(&dir, Path::new("メモ.pdf")), dir.join("メモ (2).pdf"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn a_saved_file_is_marked_as_from_the_internet() {
        let dir = scratch("marked");
        let file = dir.join("請求書.zip");
        std::fs::write(&file, "PK").unwrap();
        assert!(mark_from_internet(&file));
        let mark = platform::read(&file).expect("marked");
        #[cfg(target_os = "macos")]
        assert!(mark.starts_with("0083;") && mark.ends_with(";Memoca;"), "{mark}");
        #[cfg(windows)]
        assert!(mark.contains("ZoneId=3"), "{mark}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
