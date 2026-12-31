use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use tao::window::Window;

/// EMDE_DATA_DIR (`custom`) lets tests use an isolated profile.
fn resolve_data_dir(custom: Option<OsString>, local_app_data: Option<OsString>) -> PathBuf {
    match custom {
        Some(p) => PathBuf::from(p),
        None => local_app_data.map(PathBuf::from).unwrap_or_else(std::env::temp_dir).join("emde"),
    }
}

pub fn data_dir() -> PathBuf {
    let d = resolve_data_dir(std::env::var_os("EMDE_DATA_DIR"), std::env::var_os("LOCALAPPDATA"));
    let _ = std::fs::create_dir_all(&d);
    d
}

pub fn recovery_dir() -> PathBuf {
    let d = data_dir().join("recovery");
    let _ = std::fs::create_dir_all(&d);
    d
}

#[derive(Serialize, Deserialize)]
pub struct WindowState {
    pub w: f64,
    pub h: f64,
    pub maximized: bool,
}

pub fn load_window_state() -> WindowState {
    read_window_state(&data_dir())
}

fn read_window_state(dir: &Path) -> WindowState {
    std::fs::read_to_string(dir.join("window.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<WindowState>(&s).ok())
        .filter(|s| s.w >= 480.0 && s.h >= 320.0 && s.w < 10000.0 && s.h < 10000.0)
        .unwrap_or(WindowState { w: 1000.0, h: 720.0, maximized: false })
}

pub fn save_window_state(win: &Window) {
    let maximized = win.is_maximized();
    let size = (!maximized).then(|| {
        let s = win.inner_size().to_logical::<f64>(win.scale_factor());
        (s.width, s.height)
    });
    write_window_state(&data_dir(), size);
}

/// `size` is None for a maximized window, which keeps the last restored size.
fn write_window_state(dir: &Path, size: Option<(f64, f64)>) {
    let maximized = size.is_none();
    let (w, h) = size.unwrap_or_else(|| {
        let old = read_window_state(dir);
        (old.w, old.h)
    });
    let _ = std::fs::write(
        dir.join("window.json"),
        serde_json::to_string(&WindowState { w, h, maximized }).unwrap(),
    );
}

/// Atomic write: temp file in same directory, then rename over target.
pub fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!(
        "{}.emde-tmp",
        path.extension().and_then(|e| e.to_str()).unwrap_or("")
    ));
    let write = || {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(data)?;
        // On disk before the rename, so a power cut cannot leave the target empty.
        f.sync_all()
    };
    write().and_then(|()| std::fs::rename(&tmp, path)).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e
    })
}

/// The largest image that can be pasted.
pub const MAX_IMAGE: usize = 32 << 20;

/// The extension for `data` if it starts as one of the image formats a paste may write. SVG is not one:
/// it can carry script.
pub fn image_extension(data: &[u8]) -> Option<&'static str> {
    match data {
        [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n', ..] => Some("png"),
        [0xff, 0xd8, 0xff, ..] => Some("jpg"),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some("gif"),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Some("webp"),
        // The four bytes after the size are reserved and zero.
        [b'B', b'M', _, _, _, _, 0, 0, 0, 0, ..] => Some("bmp"),
        _ => None,
    }
}

/// Standard base64, or None for anything else.
pub fn decode_base64(s: &str) -> Option<Vec<u8>> {
    let s = s.trim_end_matches('=');
    let mut out = Vec::with_capacity(s.len() / 4 * 3 + 3);
    let (mut acc, mut bits) = (0u32, 0);
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

/// Writes `data` to a new file in `dir` named after `stamp` and returns the name. Nothing that is
/// already there is opened, a link included.
pub fn save_new_image(dir: &Path, stamp: u128, ext: &str, data: &[u8]) -> std::io::Result<String> {
    for n in 1..1000 {
        let suffix = if n == 1 { String::new() } else { format!("-{n}") };
        let name = format!("image-{stamp}{suffix}.{ext}");
        let path = dir.join(&name);
        let mut f = match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(f) => f,
            // A folder of that name is reported as access denied.
            Err(_) if std::fs::symlink_metadata(&path).is_ok() => continue,
            Err(e) => return Err(e),
        };
        if let Err(e) = f.write_all(data) {
            drop(f);
            let _ = std::fs::remove_file(&path);
            return Err(e);
        }
        return Ok(name);
    }
    Err(std::io::ErrorKind::AlreadyExists.into())
}

pub fn save_session(dir: &Path, json: &str) {
    let _ = write_atomic(&dir.join("session.json"), json.as_bytes());
}

pub fn load_session(dir: &Path) -> Option<String> {
    std::fs::read_to_string(dir.join("session.json")).ok()
}

/// The session to restore. A missing, unreadable or damaged session.json would start the page blank,
/// and its first cleanup would delete every recovery file, so list those as untitled tabs instead.
pub fn restore_session(dir: &Path) -> Option<String> {
    let saved = load_session(dir);
    let usable = saved
        .as_deref()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .is_some_and(|v| v["v"] == 1 && v["tabs"].is_array());
    if usable {
        return saved;
    }
    let mut ids: Vec<String> = std::fs::read_dir(dir.join("recovery"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| e.file_name().to_str()?.strip_suffix(".md").map(String::from))
        .filter(|id| is_safe_rid(id))
        .collect();
    ids.sort();
    let tabs: Vec<Value> = ids.iter().map(|id| json!({ "id": id, "dirty": true })).collect();
    (!tabs.is_empty()).then(|| json!({ "v": 1, "tabs": tabs }).to_string())
}

/// Recovery ids become file names, so nothing that could leave the directory.
fn is_safe_rid(rid: &str) -> bool {
    rid.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

pub fn write_recovery(dir: &Path, rid: &str, text: &str) {
    if is_safe_rid(rid) && !rid.is_empty() {
        let _ = write_atomic(&dir.join(format!("{rid}.md")), text.as_bytes());
    }
}

/// `Ok(None)` means there is no such file. An error means there may be unsaved text that could not be
/// read, which the page must not let go of.
pub fn read_recovery(dir: &Path, rid: &str) -> std::io::Result<Option<String>> {
    if !is_safe_rid(rid) {
        return Ok(None);
    }
    match std::fs::read_to_string(dir.join(format!("{rid}.md"))) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Remove recovery files whose id is not in `keep`. Temp files are left alone:
/// one may belong to a write that is still running.
pub fn gc_recovery(dir: &Path, keep: &[String]) {
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().to_string();
            if n.ends_with(".emde-tmp") {
                continue;
            }
            let stem = n.trim_end_matches(".md");
            // A file that cannot be read was never offered to the user, so it stays.
            if !keep.iter().any(|k| k == stem) && std::fs::read_to_string(e.path()).is_ok() {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::TempDir;

    #[test]
    fn data_dir_prefers_override_then_local_app_data_then_temp() {
        let os = |s: &str| Some(OsString::from(s));
        assert_eq!(resolve_data_dir(os(r"C:\custom"), os(r"C:\local")), PathBuf::from(r"C:\custom"));
        assert_eq!(resolve_data_dir(None, os(r"C:\local")), Path::new(r"C:\local").join("emde"));
        assert_eq!(resolve_data_dir(None, None), std::env::temp_dir().join("emde"));
    }

    fn size(s: WindowState) -> (f64, f64, bool) {
        (s.w, s.h, s.maximized)
    }

    #[test]
    fn window_state_defaults_when_missing_corrupt_or_out_of_range() {
        let t = TempDir::new();
        let default = (1000.0, 720.0, false);
        assert_eq!(size(read_window_state(t.path())), default);
        for bad in [
            "not json",
            r#"{"w":800}"#,
            r#"{"w":479,"h":600,"maximized":false}"#,
            r#"{"w":800,"h":319,"maximized":false}"#,
            r#"{"w":10000,"h":600,"maximized":false}"#,
            r#"{"w":800,"h":10000,"maximized":true}"#,
        ] {
            t.file("window.json", bad);
            assert_eq!(size(read_window_state(t.path())), default, "{bad}");
        }
        t.file("window.json", r#"{"w":480,"h":320,"maximized":true}"#);
        assert_eq!(size(read_window_state(t.path())), (480.0, 320.0, true));
    }

    #[test]
    fn maximizing_keeps_the_last_restored_size() {
        let t = TempDir::new();
        write_window_state(t.path(), Some((800.0, 600.0)));
        assert_eq!(size(read_window_state(t.path())), (800.0, 600.0, false));
        write_window_state(t.path(), None);
        assert_eq!(size(read_window_state(t.path())), (800.0, 600.0, true));
    }

    #[test]
    fn write_atomic_creates_and_replaces_without_leaving_temp_files() {
        let t = TempDir::new();
        let p = t.path().join("note.md");
        write_atomic(&p, b"one").unwrap();
        write_atomic(&p, b"two").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"two");
        let bare = t.path().join("noext");
        write_atomic(&bare, b"x").unwrap();
        assert_eq!(t.names(), ["noext", "note.md"]);
    }

    #[test]
    fn write_atomic_cleans_up_when_the_target_cannot_be_replaced() {
        let t = TempDir::new();
        let p = t.path().join("folder.md");
        std::fs::create_dir(&p).unwrap();
        assert!(write_atomic(&p, b"x").is_err());
        assert_eq!(t.names(), ["folder.md"]);
        assert!(write_atomic(&t.path().join("missing").join("a.md"), b"x").is_err());
    }

    #[test]
    fn image_types_are_told_by_their_content() {
        for (data, ext) in [
            (&b"\x89PNG\r\n\x1a\nrest"[..], "png"),
            (b"\xff\xd8\xff\xe0", "jpg"),
            (b"GIF87a", "gif"),
            (b"GIF89a", "gif"),
            (b"RIFF\x04\0\0\0WEBPVP8 ", "webp"),
            (b"BM\x3a\0\0\0\0\0\0\0", "bmp"),
        ] {
            assert_eq!(image_extension(data), Some(ext), "{data:?}");
        }
        for data in [&b""[..], b"<svg xmlns='http://www.w3.org/2000/svg'/>", b"<?xml version='1.0'?><svg/>", b"MZ\x90\0", b"BM and text", b"RIFF\x04\0\0\0WAVE", b"\x89PNG"] {
            assert_eq!(image_extension(data), None, "{data:?}");
        }
    }

    #[test]
    fn base64_decodes_every_length_and_refuses_other_text() {
        for (text, data) in [("", &b""[..]), ("Zg==", b"f"), ("Zm8=", b"fo"), ("Zm9v", b"foo"), ("Zm9vYg==", b"foob"), ("+/8=", &[0xfb, 0xff])] {
            assert_eq!(decode_base64(text).as_deref(), Some(data), "{text}");
        }
        for text in ["Zm9v Zg==", "Zg=a", "data:,Zg==", "Zm-_"] {
            assert_eq!(decode_base64(text), None, "{text}");
        }
    }

    #[test]
    fn a_new_image_never_replaces_a_file() {
        let t = TempDir::new();
        t.file("image-7.png", "first");
        std::fs::create_dir(t.path().join("image-7-2.png")).unwrap();
        assert_eq!(save_new_image(t.path(), 7, "png", b"new").unwrap(), "image-7-3.png");
        assert_eq!(std::fs::read(t.path().join("image-7.png")).unwrap(), b"first");
        assert_eq!(std::fs::read(t.path().join("image-7-3.png")).unwrap(), b"new");
        assert!(save_new_image(&t.path().join("missing"), 7, "png", b"new").is_err());
    }

    #[test]
    fn session_round_trips() {
        let t = TempDir::new();
        assert_eq!(load_session(t.path()), None);
        save_session(t.path(), r#"{"v":1}"#);
        assert_eq!(load_session(t.path()).as_deref(), Some(r#"{"v":1}"#));
        save_session(t.path(), r#"{"v":1,"tabs":[]}"#);
        assert_eq!(load_session(t.path()).as_deref(), Some(r#"{"v":1,"tabs":[]}"#));
    }

    /// Starts the app on `dir` as the page does: load the session, read each unsaved tab's text,
    /// then clean up all other recovery files. Returns the text it got back.
    fn relaunch(dir: &Path) -> Vec<String> {
        let recovery = dir.join("recovery");
        let session: serde_json::Value = restore_session(dir)
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let (mut keep, mut texts) = (Vec::new(), Vec::new());
        for tab in session["tabs"].as_array().into_iter().flatten() {
            let id = tab["id"].as_str().unwrap();
            if let Some(text) = read_recovery(&recovery, id).unwrap().filter(|_| tab["dirty"] == true) {
                keep.push(id.to_string());
                texts.push(text);
            }
        }
        gc_recovery(&recovery, &keep);
        // The page then saves what it has open.
        let tabs: Vec<_> = keep.iter().map(|id| serde_json::json!({ "id": id, "dirty": true })).collect();
        save_session(dir, &serde_json::json!({ "v": 1, "tabs": tabs }).to_string());
        texts
    }

    #[test]
    fn a_bad_session_file_keeps_unsaved_text_across_relaunches() {
        let bad: [(&str, Option<&[u8]>); 8] = [
            ("missing", None),
            ("empty", Some(b"")),
            ("zero filled", Some(&[0; 64])),
            ("truncated", Some(br#"{"v":1,"tabs":[{"id":"a1""#)),
            ("not text", Some(&[0xff, 0xfe, 0x00])),
            ("no version", Some(b"{}")),
            ("other version", Some(br#"{"v":2,"tabs":[]}"#)),
            ("no tab list", Some(br#"{"v":1}"#)),
        ];
        for (name, data) in bad {
            let t = TempDir::new();
            t.file("recovery/a1.md", "first");
            t.file("recovery/b2.md", "second");
            if let Some(d) = data {
                t.file("session.json", d);
            }
            assert_eq!(relaunch(t.path()), ["first", "second"], "{name}");
            assert_eq!(relaunch(t.path()), ["first", "second"], "{name}, second launch");
        }
    }

    #[test]
    fn a_good_session_is_restored_as_saved() {
        let t = TempDir::new();
        assert_eq!(restore_session(t.path()), None);
        t.file("recovery/old.md", "closed without saving");
        save_session(t.path(), r#"{"v":1,"tabs":[]}"#);
        assert_eq!(restore_session(t.path()).as_deref(), Some(r#"{"v":1,"tabs":[]}"#));
    }

    #[test]
    fn recovery_gc_keeps_files_it_cannot_read() {
        let t = TempDir::new();
        t.file("damaged.md", [0xff, 0xfe, 0x00]);
        gc_recovery(t.path(), &[]);
        assert_eq!(t.names(), ["damaged.md"]);
    }

    #[test]
    fn a_locked_recovery_file_is_reported_as_unreadable_not_missing() {
        use std::os::windows::fs::OpenOptionsExt;
        let t = TempDir::new();
        let p = t.file("a1.md", "unsaved");
        // Another program has it open and shares it with nobody.
        let lock = std::fs::OpenOptions::new().read(true).share_mode(0).open(&p).unwrap();
        assert!(read_recovery(t.path(), "a1").is_err());
        drop(lock);
        assert_eq!(read_recovery(t.path(), "a1").unwrap().as_deref(), Some("unsaved"));
    }

    #[test]
    fn recovery_round_trips() {
        let t = TempDir::new();
        write_recovery(t.path(), "ab12-CD", "unsaved");
        assert_eq!(t.names(), ["ab12-CD.md"]);
        assert_eq!(read_recovery(t.path(), "ab12-CD").unwrap().as_deref(), Some("unsaved"));
        assert_eq!(read_recovery(t.path(), "other").unwrap(), None);
    }

    #[test]
    fn recovery_ids_cannot_escape_the_directory() {
        let t = TempDir::new();
        let dir = t.path().join("recovery");
        std::fs::create_dir(&dir).unwrap();
        t.file("secret.md", "secret");
        for rid in ["", r"..\secret", "../secret", "a.b", "C:x"] {
            write_recovery(&dir, rid, "overwritten");
            assert_eq!(read_recovery(&dir, rid).unwrap(), None, "{rid}");
        }
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        assert_eq!(std::fs::read_to_string(t.path().join("secret.md")).unwrap(), "secret");
    }

    /// A cleanup must not take the temp file from under a write.
    #[test]
    fn recovery_gc_does_not_remove_a_write_in_progress() {
        let t = TempDir::new();
        let dir = t.path();
        let done = std::sync::atomic::AtomicBool::new(false);
        let text = "x".repeat(1 << 16);
        std::thread::scope(|s| {
            s.spawn(|| {
                while !done.load(std::sync::atomic::Ordering::Relaxed) {
                    gc_recovery(dir, &["keep".to_string()]);
                }
            });
            let lost = (0..500).find(|_| {
                let _ = std::fs::remove_file(dir.join("keep.md"));
                write_recovery(dir, "keep", &text);
                read_recovery(dir, "keep").unwrap().as_deref() != Some(text.as_str())
            });
            done.store(true, std::sync::atomic::Ordering::Relaxed);
            assert_eq!(lost, None, "a recovery write was lost");
        });
    }

    #[test]
    fn recovery_gc_removes_only_ids_not_kept() {
        let t = TempDir::new();
        for name in ["keep.md", "drop.md", "drop.md.emde-tmp"] {
            t.file(name, "x");
        }
        gc_recovery(t.path(), &["keep".to_string()]);
        assert_eq!(t.names(), ["drop.md.emde-tmp", "keep.md"]);
        gc_recovery(t.path(), &[]);
        assert_eq!(t.names(), ["drop.md.emde-tmp"]);
    }
}
