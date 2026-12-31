#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assoc;
mod chrome;
mod fileops;
mod host;
mod nav;
mod search;
mod session_end;
mod single;
mod store;
#[cfg(test)]
mod testutil;

use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy},
    platform::windows::{IconExtWindows, WindowBuilderExtWindows, WindowExtWindows},
    window::{Icon, Theme, WindowBuilder},
};
use wry::{DragDropEvent, NewWindowResponse, WebContext, WebViewBuilder, WebViewExtWindows};

pub enum UserEvent {
    /// JS expression to evaluate in the page.
    Eval(String),
    OpenPaths(Vec<String>),
    SetTitle(String),
    /// Print the page to a PDF at this path, and report how it went.
    PrintPdf(PathBuf, std::sync::mpsc::Sender<Result<(), String>>),
    /// "light", "dark", or anything else to follow Windows.
    SetTheme(String),
    Show,
    /// JS has flushed its state; really exit.
    ExitNow,
    Window(WindowAction),
}

/// What the page's title bar asks of the window.
pub enum WindowAction {
    /// The zoom factor of the page.
    Zoom(f64),
    Minimize,
    ToggleMaximize,
    Close,
    /// Where the maximize button is, in physical pixels: x, y, width, height.
    MaximizeRect([i32; 4]),
    MaximizeHover(bool),
}

pub type Proxy = EventLoopProxy<UserEvent>;

const INDEX_HTML: &[u8] = include_bytes!("../ui/dist/index.html");
const APP_JS: &[u8] = include_bytes!("../ui/dist/app.js");
const APP_CSS: &[u8] = include_bytes!("../ui/dist/app.css");
const DIAGRAM_FONT: &[u8] = include_bytes!("../ui/dist/virgil.woff2");
/// The fonts the math stylesheet asks for, by the name after "KaTeX_".
macro_rules! math_fonts {
    ($($name:literal),*) => {
        &[$(($name, include_bytes!(concat!("../ui/dist/fonts/KaTeX_", $name, ".woff2")))),*]
    };
}
const MATH_FONTS: &[(&str, &[u8])] = math_fonts![
    "AMS-Regular", "Caligraphic-Bold", "Caligraphic-Regular", "Fraktur-Bold", "Fraktur-Regular",
    "Main-Bold", "Main-BoldItalic", "Main-Italic", "Main-Regular", "Math-BoldItalic", "Math-Italic",
    "SansSerif-Bold", "SansSerif-Italic", "SansSerif-Regular", "Script-Regular", "Size1-Regular",
    "Size2-Regular", "Size3-Regular", "Size4-Regular", "Typewriter-Regular"
];

fn math_font(path: &str) -> Option<&'static [u8]> {
    let name = path.strip_prefix("/fonts/KaTeX_")?.strip_suffix(".woff2")?;
    MATH_FONTS.iter().find(|f| f.0 == name).map(|f| f.1)
}

/// Resource id of the application icon that build.rs embeds.
const ICON_ID: u16 = 1;
/// Embedded so the notices travel with a lone emde.exe.
const LICENSES: &str = concat!(
    include_str!("../licenses/Virgil-OFL.txt"),
    "\n\n",
    include_str!("../licenses/roughjs-MIT.txt"),
    "\n\n",
    include_str!("../licenses/KaTeX-MIT.txt"),
    "\n\n",
    include_str!("../licenses/KaTeX-fonts-OFL.txt")
);

fn message_box(title: &str, text: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
    let w = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    unsafe { MessageBoxW(std::ptr::null_mut(), w(text).as_ptr(), w(title).as_ptr(), MB_OK | MB_ICONERROR) };
}

/// Drops the `\\?\` form that `canonicalize` returns, where an ordinary path says the same.
fn plain_path(path: &str) -> String {
    if let Some(share) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{share}");
    }
    match path.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.to_string(),
        _ => path.to_string(),
    }
}

/// A command-line argument as a full path, worked out from the text alone. A mapped drive keeps
/// its letter: resolving it on disk would give the share's path instead.
fn full_path(arg: &str) -> Option<String> {
    Some(plain_path(&std::path::absolute(arg).ok()?.to_string_lossy()))
}

/// `path` with its last part spelled as `on_disk` has it. A root has no name of its own, even when
/// it stands for a folder that does.
fn with_disk_name(mut path: PathBuf, on_disk: &Path) -> PathBuf {
    if let (Some(_), Some(name)) = (path.file_name(), on_disk.file_name()) {
        path.set_file_name(name);
    }
    path
}

/// The path to open for a command-line argument, or None for one to ignore. Where nothing is there yet,
/// the full path keeps any trailing separator, so that the page can tell a folder was meant.
fn startup_path(arg: &str) -> Option<String> {
    let full = full_path(arg)?;
    // Rebuilding from the parts drops a trailing separator.
    let path: PathBuf = Path::new(&full).components().collect();
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        // A mistyped option is not the name of a new file; `.\-name.md` is.
        return (!arg.starts_with('-')).then_some(full);
    };
    // Saving replaces the file at the path, so follow a link here to leave the link in place.
    if meta.is_symlink() {
        return Some(plain_path(&std::fs::canonicalize(&path).ok()?.to_string_lossy()));
    }
    // Saving also gives the file this name, so take the disk's spelling over the argument's.
    let path = match std::fs::canonicalize(&path) {
        Ok(on_disk) => with_disk_name(path, &on_disk),
        Err(_) => path,
    };
    Some(path.to_string_lossy().into_owned())
}

/// The embedded icon at the size Windows wants for `metric` (SM_CXSMICON or SM_CXICON).
fn app_icon(metric: i32) -> Option<Icon> {
    let px = unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetSystemMetrics(metric) } as u32;
    Icon::from_resource(ICON_ID, Some((px, px).into())).ok()
}

fn main() {
    let t0 = std::time::Instant::now();
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--register") {
        std::process::exit(assoc::register_file_association(true));
    }
    if args.iter().any(|a| a == "--unregister") {
        std::process::exit(assoc::register_file_association(false));
    }
    let paths: Vec<String> = args
        .iter()
        .filter(|a| !a.starts_with("--"))
        .filter_map(|a| startup_path(a))
        .collect();

    // Single instance: forward paths to the running window and exit.
    let _guard = match single::acquire(&paths) {
        single::Role::Secondary => return,
        single::Role::Primary(g) => g,
    };

    if wry::webview_version().is_err() {
        message_box(
            "emde",
            "The Microsoft Edge WebView2 Runtime is required but was not found.\n\n\
             Install the Evergreen runtime from:\nhttps://developer.microsoft.com/microsoft-edge/webview2/\n\nthen start emde again.",
        );
        return;
    }

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    single::listen(proxy.clone());

    let win_state = store::load_window_state();
    use windows_sys::Win32::UI::WindowsAndMessaging::{SM_CXICON, SM_CXSMICON};
    let window = WindowBuilder::new()
        .with_title("emde")
        .with_window_icon(app_icon(SM_CXSMICON))
        .with_taskbar_icon(app_icon(SM_CXICON))
        .with_inner_size(LogicalSize::new(win_state.w, win_state.h))
        .with_min_inner_size(LogicalSize::new(480.0, 320.0))
        .with_maximized(win_state.maximized)
        // The page draws the title bar. The shadow keeps the native frame's edges and animations.
        .with_decorations(false)
        .with_undecorated_shadow(true)
        .with_visible(false)
        .build(&event_loop)
        .expect("window");
    let window = Rc::new(window);

    let startup: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(paths));
    let host = host::Host::new(proxy.clone(), startup);

    let mut ctx = WebContext::new(Some(store::data_dir().join("webview2")));
    let h = host.clone();
    let p_dd = proxy.clone();
    let webview = WebViewBuilder::new_with_web_context(&mut ctx)
        .with_custom_protocol("emde".into(), |_id, req| {
            let path = req.uri().path().to_string();
            let (status, mime, body): (u16, &str, std::borrow::Cow<'static, [u8]>) = match path.as_str() {
                "/" | "/index.html" => (200, "text/html; charset=utf-8", INDEX_HTML.into()),
                "/app.js" => (200, "text/javascript; charset=utf-8", APP_JS.into()),
                "/app.css" => (200, "text/css; charset=utf-8", APP_CSS.into()),
                "/virgil.woff2" => (200, "font/woff2", DIAGRAM_FONT.into()),
                "/licenses.txt" => (200, "text/plain; charset=utf-8", LICENSES.as_bytes().into()),
                p if math_font(p).is_some() => (200, "font/woff2", math_font(p).unwrap_or_default().into()),
                p if p.starts_with("/file/") => match host::serve_local_image(&p[6..]) {
                    Some((m, b)) => (200, m, b.into()),
                    None => (404, "text/plain", b"not found".to_vec().into()),
                },
                _ => (404, "text/plain", b"not found".to_vec().into()),
            };
            wry::http::Response::builder()
                .status(status)
                .header("Content-Type", mime)
                .header(
                    "Content-Security-Policy",
                    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'",
                )
                .header("Cache-Control", "no-store")
                .body(body)
                .unwrap()
        })
        .with_url(nav::APP_URL)
        // The page handles the zoom keys and Ctrl+wheel, so that the level can be saved. WebView2's own
        // zoom would apply them a second time.
        .with_hotkeys_zoom(false)
        // Links in a document reach the default browser through `open_external`, not by navigating.
        .with_navigation_handler(|url| nav::is_app_page(&url))
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_ipc_handler(move |req| {
            if nav::is_app_page(&req.uri().to_string()) {
                h.handle(req.body());
            }
        })
        .with_drag_drop_handler(move |ev| match ev {
            DragDropEvent::Drop { paths, .. } if !paths.is_empty() => {
                let v: Vec<String> = paths.iter().map(|p| p.to_string_lossy().to_string()).collect();
                let _ = p_dd.send_event(UserEvent::OpenPaths(v));
                true
            }
            DragDropEvent::Enter { paths, .. } => !paths.is_empty(),
            DragDropEvent::Over { .. } => false,
            _ => false,
        })
        .build(window.as_ref());
    let webview = match webview {
        Ok(w) => w,
        Err(e) => {
            message_box("emde", &format!("Could not start the WebView2 editor surface:\n{e}"));
            return;
        }
    };

    let zones = chrome::create(window.hwnd() as _, &proxy);
    let webview = Rc::new(webview);
    let page = webview.clone();
    session_end::watch(window.clone(), move || {
        let _ = page.evaluate_script("window.__host.recv({type:'flush'})");
    });

    // Safety net: never leave the window hidden if the page fails to report ready.
    let p = proxy.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(6));
        let _ = p.send_event(UserEvent::Show);
    });

    let mut exiting = false;
    let mut shown = false;
    let mut maximized = false;
    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        let mut close = false;
        match event {
            Event::UserEvent(ue) => match ue {
                UserEvent::Eval(js) => {
                    let _ = webview.evaluate_script(&js);
                }
                UserEvent::OpenPaths(v) => {
                    window.set_minimized(false);
                    window.set_focus();
                    let js = format!("window.__host.recv({})", serde_json::json!({"type":"open_paths","paths":v}));
                    let _ = webview.evaluate_script(&js);
                }
                UserEvent::SetTitle(t) => window.set_title(&t),
                UserEvent::PrintPdf(path, done) => print_pdf(&webview, &path, done),
                UserEvent::SetTheme(t) => {
                    // The window theme colors the frame and system menus; the webview's drives prefers-color-scheme.
                    let (frame, page) = match t.as_str() {
                        "light" => (Some(Theme::Light), wry::Theme::Light),
                        "dark" => (Some(Theme::Dark), wry::Theme::Dark),
                        _ => (None, wry::Theme::Auto),
                    };
                    window.set_theme(frame);
                    if let Err(e) = webview.set_theme(page) {
                        eprintln!("set_theme: {e}");
                    }
                }
                UserEvent::Show => {
                    if !window.is_visible() {
                        window.set_visible(true);
                        window.set_focus();
                    }
                    if !shown {
                        shown = true;
                        zones.place_top();
                        maximized = window.is_maximized();
                        send_maximized(&webview, maximized);
                        if let Some(f) = std::env::var_os("EMDE_BENCH_OUT") {
                            let _ = std::fs::write(f, format!("ready_ms={}", t0.elapsed().as_millis()));
                        }
                    }
                }
                UserEvent::ExitNow => {
                    store::save_window_state(&window);
                    *flow = ControlFlow::Exit;
                }
                UserEvent::Window(a) => match a {
                    WindowAction::Zoom(factor) => {
                        if let Err(e) = webview.zoom(factor) {
                            eprintln!("zoom: {e}");
                        }
                    }
                    WindowAction::Minimize => window.set_minimized(true),
                    WindowAction::ToggleMaximize => window.set_maximized(!window.is_maximized()),
                    WindowAction::Close => close = true,
                    WindowAction::MaximizeRect([x, y, w, h]) => zones.place_max(x, y, w, h),
                    WindowAction::MaximizeHover(on) => {
                        let js = format!("window.__host.recv({{type:'max_hover',on:{on}}})");
                        let _ = webview.evaluate_script(&js);
                    }
                },
            },
            Event::WindowEvent { event: WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. }, .. } => {
                zones.place_top();
                if maximized != window.is_maximized() {
                    maximized = !maximized;
                    send_maximized(&webview, maximized);
                }
            }
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => close = true,
            _ => {}
        }
        // The title bar's close button and Windows' own requests (Alt+F4, taskbar) end up here.
        if close {
            if exiting {
                store::save_window_state(&window);
                *flow = ControlFlow::Exit;
                return;
            }
            exiting = true;
            // Ask JS to flush session/recovery, with a fallback timer.
            let _ = webview.evaluate_script("window.__host.recv({type:'flush_and_exit'})");
            let p = proxy.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(2500));
                let _ = p.send_event(UserEvent::ExitNow);
            });
        }
    });
}

/// Prints the page, as its print style sheet has it, into a PDF at `path`. No dialog and no printer.
fn print_pdf(webview: &wry::WebView, path: &Path, done: std::sync::mpsc::Sender<Result<(), String>>) {
    use webview2_com::{Microsoft::Web::WebView2::Win32::ICoreWebView2_7, PrintToPdfCompletedHandler};
    use windows_core::{Interface, HSTRING};
    let finished = done.clone();
    let handler = PrintToPdfCompletedHandler::create(Box::new(move |error, ok| {
        let result = match error {
            Ok(()) if ok => Ok(()),
            Ok(()) => Err("the PDF could not be written".to_string()),
            Err(e) => Err(e.to_string()),
        };
        let _ = finished.send(result);
        Ok(())
    }));
    let started = webview.webview().cast::<ICoreWebView2_7>().and_then(|w| unsafe {
        w.PrintToPdf(&HSTRING::from(path.as_os_str()), None, &handler)
    });
    if let Err(e) = started {
        let _ = done.send(Err(e.to_string()));
    }
}

fn send_maximized(webview: &wry::WebView, on: bool) {
    let _ = webview.evaluate_script(&format!("window.__host.recv({{type:'maximized',on:{on}}})"));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_paths_keep_their_unc_form() {
        for (arg, path) in [
            (r"\\host.invalid\share\a.md", r"\\host.invalid\share\a.md"),
            ("//host.invalid/share/docs/a.md", r"\\host.invalid\share\docs\a.md"),
            (r"\\host.invalid\share\docs\..\a b.md", r"\\host.invalid\share\a b.md"),
            (r"\\?\UNC\host.invalid\share\a.md", r"\\host.invalid\share\a.md"),
        ] {
            assert_eq!(full_path(arg).as_deref(), Some(path), "{arg}");
        }
    }

    #[test]
    fn drive_paths_keep_their_letter() {
        for (arg, path) in [
            (r"Q:\docs\a.md", r"Q:\docs\a.md"),
            ("Q:/docs/a.md", r"Q:\docs\a.md"),
            (r"\\?\Q:\docs\a.md", r"Q:\docs\a.md"),
        ] {
            assert_eq!(full_path(arg).as_deref(), Some(path), "{arg}");
        }
    }

    #[test]
    fn other_verbatim_paths_are_left_alone() {
        assert_eq!(plain_path(r"\\?\Volume{0}\a.md"), r"\\?\Volume{0}\a.md");
    }

    #[test]
    fn startup_paths_are_full_paths() {
        let dir = testutil::TempDir::new();
        let file = dir.path().join("a.md");
        std::fs::write(&file, "x").unwrap();
        let file = file.to_str().unwrap();
        assert_eq!(startup_path(file).as_deref(), Some(file));
        assert_eq!(startup_path(""), None);
        // Tests run in the package folder.
        let manifest = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        assert_eq!(startup_path("Cargo.toml").as_deref(), manifest.to_str());
    }

    #[test]
    fn startup_paths_keep_a_file_that_is_not_there_yet() {
        let dir = testutil::TempDir::new();
        let base = dir.path().to_str().unwrap();
        for (typed, path) in [
            (r"new.md", r"new.md"),
            (r"no\new.md", r"no\new.md"),
            (r"x\..\new.md", r"new.md"),
            // Still a folder to the page.
            ("folder/", r"folder\"),
        ] {
            assert_eq!(startup_path(&format!(r"{base}\{typed}")), Some(format!(r"{base}\{path}")), "{typed}");
        }
        assert!(dir.names().is_empty());
    }

    #[test]
    fn a_mistyped_option_is_not_a_new_file() {
        for arg in ["-h", "-new", "-x.md"] {
            assert_eq!(startup_path(arg), None, "{arg}");
        }
        assert!(startup_path(r".\-x.md").unwrap().ends_with(r"\-x.md"));
    }

    #[test]
    fn startup_paths_spell_the_name_as_the_disk_does() {
        let dir = testutil::TempDir::new();
        let file = dir.file("Case.md", "x");
        let typed = dir.path().join("CASE.MD");
        assert_eq!(startup_path(typed.to_str().unwrap()).as_deref(), file.to_str());
    }

    #[test]
    fn startup_paths_drop_a_trailing_separator() {
        let dir = testutil::TempDir::new();
        let folder = dir.path().join("notes");
        std::fs::create_dir(&folder).unwrap();
        for end in [r"\", "/"] {
            let typed = format!("{}{end}", folder.display());
            assert_eq!(startup_path(&typed).as_deref(), folder.to_str(), "{typed}");
        }
    }

    #[test]
    fn a_root_does_not_take_the_name_of_what_it_stands_for() {
        let on_disk = Path::new(r"\\?\UNC\host.invalid\share\sub");
        assert_eq!(with_disk_name(PathBuf::from(r"Q:\"), on_disk), Path::new(r"Q:\"));
    }

    #[test]
    fn startup_paths_follow_a_linked_file() {
        let dir = testutil::TempDir::new();
        let (target, link) = (dir.path().join("target.md"), dir.path().join("link.md"));
        std::fs::write(&target, "x").unwrap();
        // Creating a link needs Developer Mode or elevation.
        if std::os::windows::fs::symlink_file(&target, &link).is_err() {
            return;
        }
        let found = startup_path(link.to_str().unwrap()).unwrap();
        assert!(found.ends_with(r"\target.md"), "{found}");
    }
}
