//! IPC command handling between the editor surface (JS) and native code.
use crate::{store, Proxy, UserEvent};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

#[derive(Clone)]
pub struct Host {
    proxy: Proxy,
    startup: Arc<Mutex<Vec<String>>>,
}

fn mtime_ms(p: &std::path::Path) -> f64 {
    std::fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = s.get(i + 1..i + 3).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// Serve a local image referenced from a document. Images only.
pub fn serve_local_image(enc: &str) -> Option<(&'static str, Vec<u8>)> {
    let path = std::path::PathBuf::from(percent_decode(enc));
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        _ => return None,
    };
    let data = std::fs::read(&path).ok()?;
    Some((mime, data))
}

fn is_md_like(name: &str) -> bool {
    let l = name.to_ascii_lowercase();
    [".md", ".markdown", ".mdown", ".mkd", ".txt"].iter().any(|e| l.ends_with(e))
}

const SKIP_DIRS: [&str; 2] = ["node_modules", "target"];

/// Markdown files under `root` with modification times, for the Articles view.
/// Bounded in depth and entry count; links/junctions are not followed.
fn list_articles(root: &str) -> Vec<Value> {
    let mut out = vec![];
    let mut stack = vec![(std::path::PathBuf::from(root), 0)];
    let mut seen = 0;
    while let Some((dir, depth)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            seen += 1;
            if seen > 20_000 || out.len() >= 2_000 {
                return out;
            }
            let name = e.file_name().to_string_lossy().to_string();
            let Ok(ft) = e.file_type() else { continue };
            if name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            if ft.is_dir() {
                if depth < 8 {
                    stack.push((e.path(), depth + 1));
                }
            } else if is_md_like(&name) && !name.to_ascii_lowercase().ends_with(".txt") {
                let p = e.path();
                let head = if ft.is_file() { read_head(&p) } else { String::new() };
                out.push(json!({ "path": p.to_string_lossy(), "mtime": mtime_ms(&p), "head": head }));
            }
        }
    }
    out
}

/// The first 2 KB of a file, for card previews. Cloud placeholders are left alone
/// so that listing a folder never triggers downloads.
fn read_head(p: &std::path::Path) -> String {
    use std::io::Read;
    use std::os::windows::fs::MetadataExt;
    // OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS
    const REMOTE: u32 = 0x1000 | 0x4_0000 | 0x40_0000;
    if std::fs::metadata(p).map_or(true, |m| m.file_attributes() & REMOTE != 0) {
        return String::new();
    }
    let mut buf = Vec::with_capacity(2048);
    if std::fs::File::open(p).and_then(|f| f.take(2048).read_to_end(&mut buf)).is_err() {
        return String::new();
    }
    String::from_utf8_lossy(&buf).trim_start_matches('\u{feff}').trim_end_matches('\u{fffd}').to_string()
}

static WATCH_GEN: AtomicU64 = AtomicU64::new(0);

/// Tell the page when anything under the open folder changes. A newer call replaces the watch.
fn watch_folder(path: String, proxy: Proxy) {
    use windows_sys::Win32::Foundation::{INVALID_HANDLE_VALUE, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::Storage::FileSystem::{
        FindCloseChangeNotification, FindFirstChangeNotificationW, FindNextChangeNotification,
        FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE,
    };
    use windows_sys::Win32::System::Threading::WaitForSingleObject;

    let gen = WATCH_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    if path.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        let w: Vec<u16> = path.encode_utf16().chain([0]).collect();
        let filter = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME | FILE_NOTIFY_CHANGE_LAST_WRITE;
        let h = unsafe { FindFirstChangeNotificationW(w.as_ptr(), 1, filter) };
        if h == INVALID_HANDLE_VALUE {
            return;
        }
        while WATCH_GEN.load(Ordering::SeqCst) == gen {
            match unsafe { WaitForSingleObject(h, 500) } {
                WAIT_OBJECT_0 => {
                    // Coalesce bursts (atomic saves are several events).
                    std::thread::sleep(std::time::Duration::from_millis(250));
                    let more = unsafe { FindNextChangeNotification(h) } != 0;
                    let _ = proxy.send_event(UserEvent::Eval("window.__host.recv({type:'fs_changed'})".into()));
                    if !more {
                        break;
                    }
                }
                WAIT_TIMEOUT => {}
                _ => break,
            }
        }
        unsafe { FindCloseChangeNotification(h) };
    });
}

fn render_mermaid(src: &str, dark: bool) -> Result<String, String> {
    use merman::{MermaidEngine, Renderer, SourcePresentationConfig};
    let cfg = SourcePresentationConfig::from_value(json!({
        "theme": if dark { "dark" } else { "default" },
        "htmlLabels": false,
        "flowchart": { "htmlLabels": false },
        "fontFamily": "Segoe UI, sans-serif",
    }));
    let r = Renderer::new().with_presentation_engine(MermaidEngine::new().with_site_config(cfg));
    let src = src.to_string();
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || r.render_svg(&src)))
        .map_err(|_| "renderer panicked".to_string())?
        .map(|o| o.svg().to_string())
        .map_err(|e| e.to_string())
}

impl Host {
    pub fn new(proxy: Proxy, startup: Arc<Mutex<Vec<String>>>) -> Self {
        Host { proxy, startup }
    }

    fn reply(&self, id: &Value, result: Value) {
        let js = format!("window.__host.resolve({}, {})", id, result);
        let _ = self.proxy.send_event(UserEvent::Eval(js));
    }

    pub fn handle(&self, body: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(body) else { return };
        let this = self.clone();
        let cmd = msg["cmd"].as_str().unwrap_or("").to_string();
        // Each command runs on its own thread so slow I/O or dialogs never block the UI loop.
        std::thread::spawn(move || {
            let id = msg["id"].clone();
            let s = |k: &str| msg[k].as_str().unwrap_or("").to_string();
            let result: Value = match cmd.as_str() {
                "ready" => {
                    let _ = this.proxy.send_event(UserEvent::Show);
                    json!(null)
                }
                "startup" => {
                    let v = std::mem::take(&mut *this.startup.lock().unwrap());
                    json!({ "paths": v, "version": env!("CARGO_PKG_VERSION") })
                }
                "exit_now" => {
                    let _ = this.proxy.send_event(UserEvent::ExitNow);
                    json!(null)
                }
                "set_title" => {
                    let _ = this.proxy.send_event(UserEvent::SetTitle(s("title")));
                    json!(null)
                }
                "set_theme" => {
                    let _ = this.proxy.send_event(UserEvent::SetTheme(s("theme")));
                    json!(null)
                }
                "open_dialog" => {
                    let r = rfd::FileDialog::new()
                        .add_filter("Markdown", &["md", "markdown", "mdown", "mkd", "txt"])
                        .add_filter("All files", &["*"])
                        .pick_files()
                        .unwrap_or_default();
                    json!(r.iter().map(|p| p.to_string_lossy()).collect::<Vec<_>>())
                }
                "folder_dialog" => {
                    json!(rfd::FileDialog::new().pick_folder().map(|p| p.to_string_lossy().to_string()))
                }
                "save_dialog" => {
                    let mut d = rfd::FileDialog::new().add_filter("Markdown", &["md"]).set_file_name(s("name"));
                    let dir = s("dir");
                    if !dir.is_empty() {
                        d = d.set_directory(dir);
                    }
                    json!(d.save_file().map(|p| p.to_string_lossy().to_string()))
                }
                "read_file" => match std::fs::read(s("path")) {
                    Ok(b) => {
                        let t = String::from_utf8_lossy(&b);
                        let t = t.strip_prefix('\u{feff}').unwrap_or(&t).to_string();
                        json!({ "ok": true, "text": t, "mtime": mtime_ms(std::path::Path::new(&s("path"))) })
                    }
                    Err(e) => json!({ "ok": false, "error": e.to_string() }),
                },
                "write_file" => {
                    let p = std::path::PathBuf::from(s("path"));
                    match store::write_atomic(&p, s("text").as_bytes()) {
                        Ok(_) => json!({ "ok": true, "mtime": mtime_ms(&p) }),
                        Err(e) => json!({ "ok": false, "error": e.to_string() }),
                    }
                }
                "stat" => json!({ "mtime": mtime_ms(std::path::Path::new(&s("path"))), "exists": std::path::Path::new(&s("path")).exists(), "isDir": std::path::Path::new(&s("path")).is_dir() }),
                "list_dir" => {
                    let mut dirs = vec![];
                    let mut files = vec![];
                    if let Ok(rd) = std::fs::read_dir(s("path")) {
                        for e in rd.flatten() {
                            let name = e.file_name().to_string_lossy().to_string();
                            if name.starts_with('.') || name == "node_modules" || name == "target" {
                                continue;
                            }
                            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
                            if is_dir {
                                dirs.push(name);
                            } else if is_md_like(&name) {
                                files.push(name);
                            }
                        }
                    }
                    dirs.sort_by_key(|n| n.to_lowercase());
                    files.sort_by_key(|n| n.to_lowercase());
                    json!({
                        "dirs": dirs, "files": files
                    })
                }
                "list_articles" => json!(list_articles(&s("path"))),
                "watch_folder" => {
                    watch_folder(s("path"), this.proxy.clone());
                    json!(null)
                }
                "mermaid" => match render_mermaid(&s("src"), msg["dark"].as_bool().unwrap_or(false)) {
                    Ok(svg) => json!({ "ok": true, "svg": svg }),
                    Err(e) => json!({ "ok": false, "error": e }),
                },
                "open_external" => {
                    let u = s("url");
                    let l = u.to_ascii_lowercase();
                    if (l.starts_with("http://") || l.starts_with("https://") || l.starts_with("mailto:"))
                        && !u.contains(['\r', '\n', '"', ' '])
                    {
                        let _ = std::process::Command::new("rundll32")
                            .args(["url.dll,FileProtocolHandler", &u])
                            .spawn();
                    }
                    json!(null)
                }
                "session_save" => {
                    let _ = store::write_atomic(&store::data_dir().join("session.json"), s("json").as_bytes());
                    json!(null)
                }
                "session_load" => json!(std::fs::read_to_string(store::data_dir().join("session.json")).ok()),
                "recovery_write" => {
                    let name = s("rid");
                    if name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') && !name.is_empty() {
                        let _ = store::write_atomic(&store::recovery_dir().join(format!("{name}.md")), s("text").as_bytes());
                    }
                    json!(null)
                }
                "recovery_read" => {
                    let name = s("rid");
                    if name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                        json!(std::fs::read_to_string(store::recovery_dir().join(format!("{name}.md"))).ok())
                    } else {
                        json!(null)
                    }
                }
                "recovery_gc" => {
                    let keep: Vec<String> = msg["keep"]
                        .as_array()
                        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                        .unwrap_or_default();
                    if let Ok(rd) = std::fs::read_dir(store::recovery_dir()) {
                        for e in rd.flatten() {
                            let n = e.file_name().to_string_lossy().to_string();
                            let stem = n.trim_end_matches(".md");
                            if !keep.iter().any(|k| k == stem) {
                                let _ = std::fs::remove_file(e.path());
                            }
                        }
                    }
                    json!(null)
                }
                _ => json!({ "ok": false, "error": "unknown command" }),
            };
            if !id.is_null() {
                this.reply(&id, result);
            }
        });
    }
}
