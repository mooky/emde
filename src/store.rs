use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tao::window::Window;

pub fn data_dir() -> PathBuf {
    // EMDE_DATA_DIR lets tests use an isolated profile.
    let d = match std::env::var_os("EMDE_DATA_DIR") {
        Some(p) => PathBuf::from(p),
        None => std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join("emde"),
    };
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
    std::fs::read_to_string(data_dir().join("window.json"))
        .ok()
        .and_then(|s| serde_json::from_str::<WindowState>(&s).ok())
        .filter(|s| s.w >= 480.0 && s.h >= 320.0 && s.w < 10000.0 && s.h < 10000.0)
        .unwrap_or(WindowState { w: 1000.0, h: 720.0, maximized: false })
}

pub fn save_window_state(win: &Window) {
    let maximized = win.is_maximized();
    let old = load_window_state();
    let (w, h) = if maximized {
        (old.w, old.h)
    } else {
        let s = win.inner_size().to_logical::<f64>(win.scale_factor());
        (s.width, s.height)
    };
    let _ = std::fs::write(
        data_dir().join("window.json"),
        serde_json::to_string(&WindowState { w, h, maximized }).unwrap(),
    );
}

/// Atomic write: temp file in same directory, then rename over target.
pub fn write_atomic(path: &std::path::Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension(format!(
        "{}.emde-tmp",
        path.extension().and_then(|e| e.to_str()).unwrap_or("")
    ));
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e
    })
}

/// Per-user (HKCU) file association; no admin rights needed.
pub fn register_file_association(add: bool) -> i32 {
    let exe = std::env::current_exe().unwrap().to_string_lossy().to_string();
    let reg = |args: &[&str]| {
        std::process::Command::new("reg")
            .args(args)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    };
    let mut ok = true;
    if add {
        let cmd = format!("\"{exe}\" \"%1\"");
        ok &= reg(&["add", r"HKCU\Software\Classes\emde.markdown", "/ve", "/d", "Markdown Document", "/f"]);
        ok &= reg(&["add", r"HKCU\Software\Classes\emde.markdown\shell\open\command", "/ve", "/d", &cmd, "/f"]);
        for ext in [".md", ".markdown", ".mdown"] {
            ok &= reg(&["add", &format!(r"HKCU\Software\Classes\{ext}"), "/ve", "/d", "emde.markdown", "/f"]);
        }
    } else {
        reg(&["delete", r"HKCU\Software\Classes\emde.markdown", "/f"]);
        for ext in [".md", ".markdown", ".mdown"] {
            reg(&["delete", &format!(r"HKCU\Software\Classes\{ext}"), "/f"]);
        }
    }
    if ok { 0 } else { 1 }
}
