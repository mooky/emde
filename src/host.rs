//! IPC command handling between the editor surface (JS) and native code.
use crate::{fileops, search, store, Proxy, UserEvent, WindowAction};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::path::{Path, PathBuf};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;
use windows::core::{implement, Ref, HSTRING, PCWSTR};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
};
use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
use windows::Win32::UI::Shell::{
    FileSaveDialog, IFileDialog, IFileDialogEvents, IFileDialogEvents_Impl, IFileSaveDialog, IShellItem,
    SHCreateItemFromParsingName, FDEOR_DEFAULT, FDEOR_REFUSE, FDESVR_DEFAULT, FDE_OVERWRITE_RESPONSE,
    FDE_SHAREVIOLATION_RESPONSE, FOS_FORCEFILESYSTEM, SIGDN_FILESYSPATH,
};
use windows_sys::Win32::Storage::FileSystem::QueryDosDeviceW;

#[derive(Clone)]
pub struct Host {
    proxy: Proxy,
    startup: Arc<Mutex<Vec<String>>>,
    /// The documents read or saved in this run. Images are only pasted beside one of these.
    documents: Arc<Mutex<HashSet<String>>>,
    /// The folder the sidebar shows. File actions work only inside it.
    folder: Arc<Mutex<String>>,
    /// Counts searches, so that each one knows when a newer one or a cancel has arrived.
    search: Arc<AtomicU64>,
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

/// DOS device names are devices in any folder, whatever extension follows.
pub(crate) fn is_device_name(component: &str) -> bool {
    let stem = component.split('.').next().unwrap_or("").trim_end_matches(' ').to_ascii_uppercase();
    match stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT")) {
        Some(n) => n.chars().count() == 1 && "0123456789¹²³".contains(n),
        None => ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&stem.as_str()),
    }
}

/// Whether `path` names a file under a drive letter. A test of the text alone, so that a refused
/// path never reaches the filesystem.
pub(crate) fn is_drive_path(path: &str) -> bool {
    matches!(path.as_bytes(), [d, b':', b'\\' | b'/', ..] if d.is_ascii_alphabetic())
        && path[3..].split(['\\', '/']).all(|c| !c.contains(':') && !is_device_name(c))
}

/// The file and content type behind an image request, or None if it must not be opened.
fn image_request(enc: &str) -> Option<(std::path::PathBuf, &'static str)> {
    let decoded = percent_decode(enc);
    if !is_drive_path(&decoded) {
        return None;
    }
    let path = std::path::PathBuf::from(decoded);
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
    Some((path, mime))
}

/// Where a path starts: a drive letter or a volume name, then the names under it.
fn split_root(path: &str) -> Option<(&str, Vec<&str>)> {
    let (root, rest) = path.split_once(['\\', '/'])?;
    let drive = matches!(root.as_bytes(), [d, b':'] if d.is_ascii_alphabetic());
    let volume = root
        .strip_prefix("Volume{")
        .and_then(|r| r.strip_suffix('}'))
        .is_some_and(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-'));
    (drive || volume).then(|| (root, rest.split(['\\', '/']).collect()))
}

/// Where a link's target leads, as text. `root` and `dir` say which folder holds the link.
/// None for anything that is not on a drive or volume.
fn link_destination(target: &str, root: &str, dir: &[String]) -> Option<(String, Vec<String>)> {
    let sep = |c: char| c == '\\' || c == '/';
    let (root, mut names, rest) = if let Some(t) = target.strip_prefix(r"\\?\").or_else(|| target.strip_prefix(r"\??\")) {
        let (r, rest) = split_root(t)?;
        (r, vec![], rest)
    } else if let Some(t) = target.strip_prefix(sep) {
        if t.starts_with(sep) {
            return None;
        }
        (root, vec![], t.split(sep).collect())
    } else if target.contains(':') {
        let (r, rest) = split_root(target)?;
        (r, vec![], rest)
    } else {
        (root, dir.to_vec(), target.split(sep).collect())
    };
    for name in rest {
        match name {
            "" | "." => {}
            ".." => {
                names.pop();
            }
            n if n.contains(':') || is_device_name(n) => return None,
            n => names.push(n.to_string()),
        }
    }
    Some((root.to_string(), names))
}

/// The path `path` really leads to, with every link in it replaced by its target, or None if that
/// is not somewhere we read from. Names are looked at one at a time, and each only after all those
/// before it are known, so nothing is reached through a link that has not been checked.
///
/// `device` gives what a drive letter stands for. `link` gives the target of a link, or None for
/// anything else, without following it.
///
/// The drive named in `path` may be a mapped one; a link may only lead to it or to a local disk.
pub(crate) fn real_path(
    path: &str,
    device: impl Fn(char) -> Option<String>,
    link: impl Fn(&Path) -> std::io::Result<Option<PathBuf>>,
) -> Option<PathBuf> {
    let named = path.chars().next()?;
    let (mut root, mut names) = link_destination(path, "", &[])?;
    // Each pass follows one link; the limit ends a loop of them.
    'follow: for _ in 0..40 {
        if let Some(letter) = root.strip_suffix(':').and_then(|r| r.chars().next()) {
            let dev = device(letter)?;
            // A `subst` drive is a link to a folder.
            if let Some(folder) = dev.strip_prefix(r"\??\") {
                let (r, mut n) = link_destination(&format!(r"\\?\{}\", folder.trim_end_matches('\\')), "", &[])?;
                n.append(&mut names);
                (root, names) = (r, n);
                continue;
            }
            let local = [r"\Device\Harddisk", r"\Device\CdRom", r"\Device\Floppy", r"\Device\Ramdisk"];
            if !letter.eq_ignore_ascii_case(&named) && !local.iter().any(|p| dev.starts_with(p)) {
                return None;
            }
        }
        // Verbatim, so that the name read is exactly the name that was checked.
        let mut at = PathBuf::from(format!(r"\\?\{root}\"));
        for i in 0..names.len() {
            at.push(&names[i]);
            if let Some(target) = link(&at).ok()? {
                let (r, mut n) = link_destination(target.to_str()?, &root, &names[..i])?;
                n.extend_from_slice(&names[i + 1..]);
                (root, names) = (r, n);
                continue 'follow;
            }
        }
        return Some(at);
    }
    None
}

/// What a drive letter stands for in the object namespace. Asking does not touch the drive.
pub(crate) fn drive_device(letter: char) -> Option<String> {
    let name: Vec<u16> = format!("{letter}:\0").encode_utf16().collect();
    let mut buf = [0u16; 1024];
    let n = unsafe { QueryDosDeviceW(name.as_ptr(), buf.as_mut_ptr(), buf.len() as u32) };
    let first = buf[..n as usize].split(|&c| c == 0).next()?;
    (!first.is_empty()).then(|| String::from_utf16_lossy(first))
}

/// The target of the symbolic link or junction at `path`, without following it.
pub(crate) fn link_target(path: &Path) -> std::io::Result<Option<PathBuf>> {
    if !std::fs::symlink_metadata(path)?.file_type().is_symlink() {
        return Ok(None);
    }
    std::fs::read_link(path).map(Some)
}

/// Serve a local image referenced from a document. Images only.
pub fn serve_local_image(enc: &str) -> Option<(&'static str, Vec<u8>)> {
    let (path, mime) = image_request(enc)?;
    // Textual: settles `.`, `..` and separators the way opening the path would.
    let full = std::path::absolute(path).ok()?;
    let data = std::fs::read(real_path(full.to_str()?, drive_device, link_target)?).ok()?;
    Some((mime, data))
}

/// An image of the document as a `data:` URL, for export and printing: the same files as
/// `serve_local_image` reads, up to `max` bytes.
fn export_image(enc: &str, max: usize) -> Value {
    let read = || -> Option<String> {
        use std::io::Read;
        let (path, mime) = image_request(enc)?;
        let full = std::path::absolute(path).ok()?;
        let file = std::fs::File::open(real_path(full.to_str()?, drive_device, link_target)?).ok()?;
        let mut data = vec![];
        file.take(max as u64 + 1).read_to_end(&mut data).ok()?;
        (data.len() <= max).then(|| format!("data:{mime};base64,{}", base64(&data)))
    };
    match read() {
        Some(url) => json!({ "ok": true, "url": url }),
        None => json!({ "ok": false }),
    }
}

/// The math stylesheet with its fonts inside it, so that an exported document loads nothing.
fn math_css() -> String {
    crate::MATH_FONTS.iter().fold(include_str!("../ui/dist/katex.css").to_string(), |css, (name, font)| {
        css.replace(&format!("url(fonts/KaTeX_{name}.woff2)"), &format!("url(data:font/woff2;base64,{})", base64(font)))
    })
}

/// The largest document that can be exported as HTML.
const MAX_EXPORT: usize = 192 << 20;

/// The folder the export dialog starts in and the name it suggests, for the document at `doc`.
fn export_suggestion(documents: &HashSet<String>, doc: &str, ext: &str) -> (Option<PathBuf>, String) {
    let path = Path::new(doc);
    let known = documents.contains(doc);
    let stem = path.file_stem().filter(|_| known).map(|s| s.to_string_lossy().into_owned());
    let name = format!("{}.{ext}", stem.as_deref().unwrap_or("document"));
    (path.parent().filter(|_| known).map(Path::to_path_buf), name)
}

/// The path the user picks for an export. The page never supplies it, and the dialog asks before
/// anything is replaced.
fn export_dialog(documents: &HashSet<String>, doc: &str, label: &str, ext: &'static str) -> Option<PathBuf> {
    let (dir, name) = export_suggestion(documents, doc, ext);
    save_dialog_of_type(label, ext, &name, dir.as_deref())
}

/// Not renamed here: the dialog has only asked about replacing the name it showed.
fn has_extension(path: &Path, ext: &str) -> Result<(), String> {
    let ok = path.extension().is_some_and(|e| e.eq_ignore_ascii_case(ext));
    ok.then_some(()).ok_or_else(|| format!("the file name has to end in .{ext}"))
}

/// Saves the exported document `html` where the user says.
fn save_html(html: &str, choose: impl FnOnce() -> Option<PathBuf>) -> Value {
    let save = || -> Result<bool, String> {
        if html.len() > MAX_EXPORT {
            return Err(format!("the document is larger than {} MB", MAX_EXPORT >> 20));
        }
        if !html.starts_with("<!doctype html>") {
            return Err("that is not an exported document".into());
        }
        let Some(path) = choose() else { return Ok(false) };
        has_extension(&path, "html")?;
        store::write_atomic(&path, html.as_bytes()).map_err(|e| e.to_string())?;
        Ok(true)
    };
    saved_reply(save())
}

fn saved_reply(result: Result<bool, String>) -> Value {
    match result {
        Ok(saved) => json!({ "ok": true, "saved": saved }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

/// Saves a PDF where the user says. `print` writes what the page would print to the path it is given.
/// That is beside the chosen file at first, so that a failure leaves an existing file as it was.
fn save_pdf(choose: impl FnOnce() -> Option<PathBuf>, print: impl FnOnce(&Path) -> Result<(), String>) -> Value {
    let save = || -> Result<bool, String> {
        let Some(path) = choose() else { return Ok(false) };
        has_extension(&path, "pdf")?;
        let tmp = path.with_extension("pdf.emde-tmp");
        print(&tmp)
            .and_then(|()| std::fs::rename(&tmp, &path).map_err(|e| e.to_string()))
            .inspect_err(|_| drop(std::fs::remove_file(&tmp)))?;
        Ok(true)
    };
    saved_reply(save())
}

/// The folder an image pasted into the document at `doc` is saved in, and what its link starts with:
/// `assets` beside the document if there is such a folder, else the document's own folder. Links are
/// resolved as for loading images, and `assets` must not lead out of the document's folder.
fn image_folder(doc: &str) -> Result<(PathBuf, &'static str), String> {
    let refused = || "images can only be saved for a document on a local or mapped drive".to_string();
    if !is_drive_path(doc) {
        return Err(refused());
    }
    let full = std::path::absolute(doc).map_err(|e| e.to_string())?;
    let (Some(parent), Some(name)) = (full.parent(), full.file_name()) else { return Err(refused()) };
    // Only a path that has passed `real_path` is followed, to get the disk's own spelling of it.
    let resolve = |p: &Path| real_path(p.to_str()?, drive_device, link_target).and_then(|p| std::fs::canonicalize(p).ok());
    let folder = resolve(parent).ok_or_else(refused)?;
    if std::fs::symlink_metadata(folder.join(name)).is_err() {
        return Err("the document is not there; save it first".into());
    }
    match std::fs::symlink_metadata(folder.join("assets")) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok((folder, "")),
        Err(e) => Err(e.to_string()),
        Ok(m) if m.is_file() => Ok((folder, "")),
        Ok(_) => resolve(&parent.join("assets"))
            .filter(|p| p.is_dir() && p.starts_with(&folder))
            .map(|p| (p, "assets/"))
            .ok_or_else(|| "the assets folder is a link that leads out of the document's folder".into()),
    }
}

/// Saves the pasted image `data` (base64) for the open document `doc`. The page supplies only the
/// bytes: the folder follows from the document, and the name and type are chosen here.
fn save_image(documents: &HashSet<String>, doc: &str, data: &str) -> Value {
    let save = || -> Result<String, String> {
        if !documents.contains(doc) {
            return Err("that document is not open".into());
        }
        let too_big = || format!("the image is larger than {} MB", store::MAX_IMAGE >> 20);
        if data.len() > store::MAX_IMAGE.div_ceil(3) * 4 {
            return Err(too_big());
        }
        let bytes = store::decode_base64(data).ok_or("the image data is damaged")?;
        if bytes.len() > store::MAX_IMAGE {
            return Err(too_big());
        }
        let ext = store::image_extension(&bytes).ok_or("it is not a PNG, JPEG, GIF, WebP or BMP image")?;
        let (folder, prefix) = image_folder(doc)?;
        let stamp = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
        let name = store::save_new_image(&folder, stamp, ext, &bytes).map_err(|e| e.to_string())?;
        Ok(format!("{prefix}{name}"))
    };
    match save() {
        Ok(link) => json!({ "ok": true, "link": link }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

/// The largest diagram that can be saved, with its font.
const MAX_SVG: usize = 16 << 20;
/// The font of hand-drawn diagram labels, which a copied or saved diagram carries with it.
const DIAGRAM_FONT: &[u8] = include_bytes!("../ui/dist/virgil.woff2");

fn base64(data: &[u8]) -> String {
    const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |n, (i, b)| n | u32::from(*b) << (16 - 8 * i));
        for i in 0..4 {
            out.push(if i <= chunk.len() { DIGITS[(n >> (18 - 6 * i)) as usize & 63] as char } else { '=' });
        }
    }
    out
}

/// The folder the diagram save dialog starts in and the name it suggests, for the document at `doc`.
/// Only a document that was read or saved in this run is taken at its word.
fn diagram_suggestion(documents: &HashSet<String>, doc: &str) -> (Option<PathBuf>, String) {
    let path = Path::new(doc);
    let known = documents.contains(doc);
    let stem = path.file_stem().filter(|_| known).map(|s| s.to_string_lossy().into_owned());
    let name = stem.map_or_else(|| "diagram.svg".to_string(), |s| format!("{s}-diagram.svg"));
    (path.parent().filter(|_| known).map(Path::to_path_buf), name)
}

/// Keeps the save dialog from asking about replacing a file of another kind than `.ext`, which would
/// be refused after all. The name typed gets the extension added instead, in the folder it was typed
/// for, and Save asks about that.
#[implement(IFileDialogEvents)]
struct OnlyReplace(&'static str);

impl IFileDialogEvents_Impl for OnlyReplace_Impl {
    fn OnOverwrite(&self, dialog: Ref<IFileDialog>, item: Ref<IShellItem>) -> windows::core::Result<FDE_OVERWRITE_RESPONSE> {
        let item = item.ok()?;
        // SAFETY: the name is read before it is freed.
        let path = unsafe {
            let name = item.GetDisplayName(SIGDN_FILESYSPATH)?;
            let path = PathBuf::from(OsString::from_wide(name.as_wide()));
            CoTaskMemFree(Some(name.0.cast_const().cast()));
            path
        };
        if has_extension(&path, self.0).is_ok() {
            return Ok(FDEOR_DEFAULT);
        }
        if let Some(name) = path.file_name() {
            let mut name = name.to_os_string();
            name.push(format!(".{}", self.0));
            let dialog = dialog.ok()?;
            // SAFETY: the dialog that is calling is open.
            unsafe {
                // A path typed for another folder leaves the dialog in the one it was showing.
                dialog.SetFolder(&item.GetParent()?)?;
                dialog.SetFileName(&HSTRING::from(name.as_os_str()))?;
            }
        }
        Ok(FDEOR_REFUSE)
    }
    fn OnFileOk(&self, _: Ref<IFileDialog>) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnFolderChanging(&self, _: Ref<IFileDialog>, _: Ref<IShellItem>) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnFolderChange(&self, _: Ref<IFileDialog>) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnSelectionChange(&self, _: Ref<IFileDialog>) -> windows::core::Result<()> {
        Ok(())
    }
    fn OnShareViolation(&self, _: Ref<IFileDialog>, _: Ref<IShellItem>) -> windows::core::Result<FDE_SHAREVIOLATION_RESPONSE> {
        Ok(FDESVR_DEFAULT)
    }
    fn OnTypeChange(&self, _: Ref<IFileDialog>) -> windows::core::Result<()> {
        Ok(())
    }
}

/// A save dialog for `.ext` files, which `rfd`'s cannot keep from asking about other ones.
fn save_dialog_of_type(label: &str, ext: &'static str, name: &str, dir: Option<&Path>) -> Option<PathBuf> {
    // SAFETY: the strings outlive the calls that read them, and the dialog and its items are released
    // before COM is.
    unsafe {
        let com = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let show = || -> windows::core::Result<PathBuf> {
            let dialog: IFileSaveDialog = CoCreateInstance(&FileSaveDialog, None, CLSCTX_ALL)?;
            let (label, spec) = (HSTRING::from(label), HSTRING::from(format!("*.{ext}")));
            dialog.SetFileTypes(&[COMDLG_FILTERSPEC { pszName: PCWSTR(label.as_ptr()), pszSpec: PCWSTR(spec.as_ptr()) }])?;
            dialog.SetDefaultExtension(&HSTRING::from(ext))?;
            dialog.SetOptions(dialog.GetOptions()? | FOS_FORCEFILESYSTEM)?;
            dialog.SetFileName(&HSTRING::from(name))?;
            // A folder that cannot be opened leaves the dialog where Windows puts it.
            if let Some(Ok(folder)) = dir.map(|d| SHCreateItemFromParsingName::<_, _, IShellItem>(&HSTRING::from(d), None)) {
                dialog.SetFolder(&folder)?;
            }
            dialog.Advise(&IFileDialogEvents::from(OnlyReplace(ext)))?;
            dialog.Show(None)?; // an error when cancelled
            let chosen = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
            let path = PathBuf::from(OsString::from_wide(chosen.as_wide()));
            CoTaskMemFree(Some(chosen.0.cast_const().cast()));
            Ok(path)
        };
        let picked = show().ok();
        if com.is_ok() {
            CoUninitialize();
        }
        picked
    }
}

/// Saves the diagram `svg` where the user says. The page supplies the picture and never the path:
/// `choose` is the save dialog, which also asks before anything is replaced.
fn save_svg(svg: &str, choose: impl FnOnce() -> Option<PathBuf>) -> Value {
    let save = || -> Result<bool, String> {
        if svg.len() > MAX_SVG {
            return Err(format!("the diagram is larger than {} MB", MAX_SVG >> 20));
        }
        if !svg.starts_with("<svg ") {
            return Err("that is not a diagram".into());
        }
        let Some(path) = choose() else { return Ok(false) };
        // Not renamed here: the dialog has only asked about replacing the name it showed.
        if !path.extension().is_some_and(|e| e.eq_ignore_ascii_case("svg")) {
            return Err("the file name has to end in .svg".into());
        }
        store::write_atomic(&path, svg.as_bytes()).map_err(|e| e.to_string())?;
        Ok(true)
    };
    match save() {
        Ok(saved) => json!({ "ok": true, "saved": saved }),
        Err(error) => json!({ "ok": false, "error": error }),
    }
}

pub(crate) fn is_md_like(name: &str) -> bool {
    let l = name.to_ascii_lowercase();
    [".md", ".markdown", ".mdown", ".mkd", ".txt"].iter().any(|e| l.ends_with(e))
}

pub(crate) const SKIP_DIRS: [&str; 2] = ["node_modules", "target"];

/// Visits the files of the folder `root`, leaving out hidden ones and `SKIP_DIRS`. Bounded in depth and
/// entry count; links/junctions are not followed. `visit` returns false to stop. Returns false if
/// anything was left out by those bounds or by stopping, and the number of folders that could not be read.
pub(crate) fn walk_folder(root: &Path, mut visit: impl FnMut(&std::fs::DirEntry, std::fs::FileType) -> bool) -> (bool, usize) {
    let mut complete = true;
    let mut unreadable = 0;
    let mut stack = vec![(root.to_path_buf(), 0)];
    let mut seen = 0;
    while let Some((dir, depth)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            unreadable += 1;
            continue;
        };
        for e in rd.flatten() {
            seen += 1;
            if seen > 20_000 {
                return (false, unreadable);
            }
            let name = e.file_name().to_string_lossy().to_string();
            let Ok(ft) = e.file_type() else { continue };
            if name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            if ft.is_dir() {
                if depth < 8 {
                    stack.push((e.path(), depth + 1));
                } else {
                    complete = false;
                }
            } else if !visit(&e, ft) {
                return (false, unreadable);
            }
        }
    }
    (complete, unreadable)
}

/// Markdown files under `root` with modification times, for the Articles view. Quick open also wants
/// text files, and Markdown files past the view's limit: those are marked `plain` and left unread.
fn list_articles(root: &str) -> Vec<Value> {
    let mut out = vec![];
    let mut articles = 0;
    walk_folder(Path::new(root), |e, ft| {
        let name = e.file_name().to_string_lossy().to_string();
        if !is_md_like(&name) {
            return true;
        }
        if articles >= 2_000 || name.to_ascii_lowercase().ends_with(".txt") {
            out.push(json!({ "path": e.path().to_string_lossy(), "plain": true }));
            return true;
        }
        articles += 1;
        let p = e.path();
        let head = if ft.is_file() { read_head(&p) } else { String::new() };
        out.push(json!({ "path": p.to_string_lossy(), "mtime": mtime_ms(&p), "head": head }));
        true
    });
    out
}

/// Whether a file with these attributes is a cloud placeholder, so that reading it would download it.
pub(crate) fn is_online_only(attributes: u32) -> bool {
    // OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS
    attributes & (0x1000 | 0x4_0000 | 0x40_0000) != 0
}

/// The first 2 KB of a file, for card previews. Cloud placeholders are left alone
/// so that listing a folder never triggers downloads.
fn read_head(p: &std::path::Path) -> String {
    use std::io::Read;
    use std::os::windows::fs::MetadataExt;
    if std::fs::metadata(p).map_or(true, |m| is_online_only(m.file_attributes())) {
        return String::new();
    }
    let mut buf = Vec::with_capacity(2048);
    if std::fs::File::open(p).and_then(|f| f.take(2048).read_to_end(&mut buf)).is_err() {
        return String::new();
    }
    String::from_utf8_lossy(&buf).trim_start_matches('\u{feff}').trim_end_matches('\u{fffd}').to_string()
}

static WATCH_GEN: AtomicU64 = AtomicU64::new(0);

/// Set once the page has written its session, for the sign-out wait.
pub static FLUSHED: AtomicBool = AtomicBool::new(false);

/// The commands that save state. They run on the calling thread, so they finish in the order sent
/// and an `exit_now` or `flushed` that follows them means the files are on disk.
fn save_state(data_dir: &Path, cmd: &str, msg: &Value) -> bool {
    let s = |k: &str| msg[k].as_str().unwrap_or("");
    let recovery = || {
        let d = data_dir.join("recovery");
        let _ = std::fs::create_dir_all(&d);
        d
    };
    match cmd {
        "session_save" => store::save_session(data_dir, s("json")),
        "recovery_write" => store::write_recovery(&recovery(), s("rid"), s("text")),
        "recovery_gc" => {
            let keep: Vec<String> = msg["keep"]
                .as_array()
                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            store::gc_recovery(&recovery(), &keep);
        }
        "flushed" => FLUSHED.store(true, Ordering::SeqCst),
        _ => return false,
    }
    true
}

fn window_action(msg: &Value) -> Option<WindowAction> {
    match msg["cmd"].as_str()? {
        "minimize" => Some(WindowAction::Minimize),
        "toggle_maximize" => Some(WindowAction::ToggleMaximize),
        "close_window" => Some(WindowAction::Close),
        // The range of the page's zoom levels.
        "set_zoom" => msg["factor"].as_f64().filter(|f| (0.5..=2.0).contains(f)).map(WindowAction::Zoom),
        "max_rect" => {
            let n = |k: &str| msg[k].as_f64().map(|v| v.round() as i32);
            Some(WindowAction::MaximizeRect([n("x")?, n("y")?, n("w")?, n("h")?]))
        }
        _ => None,
    }
}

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

const BOM: char = '\u{feff}';
const NOT_UTF8: &str = "it is not UTF-8 text (it may be UTF-16 or ANSI), so emde left it unchanged";

/// A document's text and whether it starts with a byte order mark, or None if it is not UTF-8 text.
/// UTF-16 without a mark can pass as UTF-8, but holds NUL characters.
pub(crate) fn decode(bytes: Vec<u8>) -> Option<(String, bool)> {
    let mut text = String::from_utf8(bytes).ok().filter(|t| !t.contains('\0'))?;
    let bom = text.starts_with(BOM);
    if bom {
        text.remove(0);
    }
    Some((text, bom))
}

/// `refused` marks a file that was read but is not text emde can write back unchanged; `missing` one
/// that is not there.
fn read_file(path: &str) -> Value {
    match std::fs::read(path) {
        Ok(b) => match decode(b) {
            Some((text, bom)) => {
                json!({ "ok": true, "text": text, "bom": bom, "mtime": mtime_ms(Path::new(path)) })
            }
            None => json!({ "ok": false, "refused": true, "error": NOT_UTF8 }),
        },
        Err(e) => json!({ "ok": false, "missing": e.kind() == std::io::ErrorKind::NotFound, "error": e.to_string() }),
    }
}

/// `text` is null when there is no recovery file; `ok` is false when there may be one that was not read.
fn read_recovery(dir: &Path, rid: &str) -> Value {
    match store::read_recovery(dir, rid) {
        Ok(text) => json!({ "ok": true, "text": text }),
        Err(e) => json!({ "ok": false, "error": e.to_string() }),
    }
}

/// `expect` is the modification time of the version the page means to replace, 0 if there must be no
/// file, and None if the user has just picked the name in the save dialog. Any other file is left alone
/// and reported as `changed`, so that a save never overwrites or recreates a file unasked.
fn write_file(path: &str, text: &str, bom: bool, expect: Option<f64>) -> Value {
    let p = std::path::PathBuf::from(path);
    let fail = |error: String| json!({ "ok": false, "error": error });
    if text.contains('\0') {
        return fail("the text contains a NUL character".into());
    }
    // Whatever the page has open, a file that `read_file` would refuse is never replaced.
    match std::fs::read(&p) {
        Ok(b) => {
            if decode(b).is_none() {
                return fail("the file there is not UTF-8 text, so emde will not replace it. Save under another name.".into());
            }
        }
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return fail(e.to_string()),
        _ => {}
    }
    if let Some(expect) = expect {
        // Within a microsecond: the number has been through the page and back as decimal text.
        if (mtime_ms(&p) - expect).abs() > 0.001 {
            return json!({ "ok": false, "changed": true, "error": "the file changed on disk" });
        }
    }
    let data = if bom { format!("{BOM}{text}") } else { text.to_string() };
    match store::write_atomic(&p, data.as_bytes()) {
        Ok(_) => json!({ "ok": true, "mtime": mtime_ms(&p) }),
        Err(e) => fail(e.to_string()),
    }
}

fn stat(path: &str) -> Value {
    let p = std::path::Path::new(path);
    json!({ "mtime": mtime_ms(p), "exists": p.exists(), "isDir": p.is_dir() })
}

/// Whether there is certainly nothing at `path`: not found, on a drive or share that answers, with
/// every link on the way leading somewhere. What is away reports "not found" too, and may come back.
fn is_gone(path: &str) -> bool {
    let p = Path::new(path);
    p.is_absolute()
        && matches!(std::fs::metadata(p), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
        && p.ancestors().last().is_some_and(Path::is_dir)
        && !p.ancestors().any(leads_nowhere)
}

/// Whether `path` is a symbolic link or junction whose target does not answer.
fn leads_nowhere(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_symlink()) && std::fs::metadata(path).is_err()
}

/// Why a new file cannot be started at `path`, where `stat` found nothing, or None if it can.
/// Only looks: the file is not created until it is saved.
fn new_file_error(path: &str) -> Option<String> {
    let p = Path::new(path);
    if !p.is_absolute() {
        return Some("it is not a full path".into());
    }
    let (Some(parent), Some(name), false) = (p.parent(), p.file_name(), path.ends_with(['\\', '/'])) else {
        return Some("there is no such folder".into());
    };
    let name = name.to_string_lossy();
    // A colon would name a stream inside another file.
    if name.contains(|c: char| c.is_control() || "<>:\"|?*".contains(c)) || name.ends_with(['.', ' ']) || is_device_name(&name) {
        return Some("that is not a valid file name".into());
    }
    let missing = |e: &std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
    match std::fs::metadata(parent) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => return Some(format!("{} is not a folder", parent.display())),
        Err(e) if missing(&e) => return Some(format!("the folder {} does not exist", parent.display())),
        Err(e) => return Some(e.to_string()),
    }
    match std::fs::symlink_metadata(p) {
        // Saving would replace the link itself.
        Ok(m) if m.is_symlink() && !p.exists() => Some("it is a link to something that is not there".into()),
        Err(e) if !missing(&e) => Some(e.to_string()),
        _ => None,
    }
}

/// Folders and Markdown files directly under `path`, for the Files tree.
fn list_dir(path: &str) -> Value {
    let mut dirs = vec![];
    let mut files = vec![];
    if let Ok(rd) = std::fs::read_dir(path) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || SKIP_DIRS.contains(&name.as_str()) {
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
    json!({ "dirs": dirs, "files": files })
}

/// Only web and mail links are handed to Windows.
fn is_external_url(u: &str) -> bool {
    let l = u.to_ascii_lowercase();
    (l.starts_with("http://") || l.starts_with("https://") || l.starts_with("mailto:"))
        && !u.contains(['\r', '\n', '"', ' '])
}

/// A rendered diagram. `card` is the theme's background color, set only when the diagram names
/// its own `theme` or `themeVariables`, or is drawn in Mermaid's default theme; the UI then keeps
/// those colors. `sketch` asks the UI to redraw it by hand.
struct Diagram {
    svg: String,
    card: Option<String>,
    sketch: bool,
}

/// The settings every diagram is rendered with.
fn mermaid_config(dark: bool) -> Value {
    json!({
        "theme": if dark { "dark" } else { "default" },
        "htmlLabels": false,
        "flowchart": { "htmlLabels": false },
        "fontFamily": "Segoe UI, sans-serif",
        // HTML labels would let a document put remote images in the SVG.
        "secure": ["htmlLabels"],
    })
}

/// Mermaid's `default` theme as it comes: its own colors, shapes and font, not the newer look
/// some diagram types default to.
fn stock_config() -> Value {
    let mut cfg = mermaid_config(false);
    cfg["look"] = json!("classic");
    if let Some(c) = cfg.as_object_mut() {
        c.remove("fontFamily");
    }
    cfg
}

/// Black ink on white paper, or the reverse, for every color a diagram can use. The greys keep
/// neighbors apart where the fill carries meaning (pie slices, gantt task states).
fn flat_palette(dark: bool) -> Value {
    let (ink, paper) = if dark { ("#e8e8e8", "#171717") } else { ("#111111", "#ffffff") };
    let greys = if dark {
        ["#3a3a3a", "#6a6a6a", "#262626", "#565656", "#484848", "#303030"]
    } else {
        ["#f0f0f0", "#a8a8a8", "#dedede", "#bcbcbc", "#cccccc", "#e8e8e8"]
    };
    let mut v = serde_json::Map::new();
    let mut set = |keys: &[&str], color: &str| {
        for k in keys {
            v.insert((*k).to_string(), json!(color));
        }
    };
    set(&[
        "background", "primaryColor", "mainBkg", "secondaryColor", "tertiaryColor", "clusterBkg", "actorBkg",
        "labelBoxBkgColor", "noteBkgColor", "edgeLabelBackground", "attributeBackgroundColorOdd",
        "attributeBackgroundColorEven", "sectionBkgColor", "altSectionBkgColor", "sectionBkgColor2",
        "quadrant1Fill", "quadrant2Fill", "quadrant3Fill", "quadrant4Fill", "rowOdd", "rowEven",
        "labelBackgroundColor", "compositeBackground", "altBackground", "stateBkg", "excludeBkgColor",
        "activeTaskBkgColor", "personBkg", "requirementBackground", "faceColor",
    ], paper);
    set(&[
        "primaryTextColor", "primaryBorderColor", "secondaryTextColor", "secondaryBorderColor", "tertiaryTextColor",
        "tertiaryBorderColor", "textColor", "titleColor", "lineColor", "nodeBorder", "nodeTextColor",
        "clusterBorder", "actorBorder", "actorTextColor", "actorLineColor", "signalColor", "signalTextColor",
        "labelBoxBorderColor", "labelTextColor", "loopTextColor", "noteBorderColor", "noteTextColor",
        "activationBorderColor", "classText", "relationColor", "relationLabelColor", "stateLabelColor",
        "transitionColor", "transitionLabelColor", "specialStateColor", "taskBorderColor", "taskTextColor",
        "taskTextOutsideColor", "taskTextLightColor", "taskTextDarkColor", "taskTextClickableColor",
        "activeTaskBorderColor", "critBorderColor", "critBkgColor", "todayLineColor", "pieStrokeColor",
        "pieOuterStrokeColor", "pieTitleTextColor", "pieSectionTextColor", "pieLegendTextColor",
        "commitLabelColor", "tagLabelColor", "tagLabelBorder", "quadrantPointFill", "quadrantPointTextFill",
        "quadrantXAxisTextFill", "quadrantYAxisTextFill", "quadrantTitleFill",
        "quadrantInternalBorderStrokeFill", "quadrantExternalBorderStrokeFill", "quadrant1TextFill",
        "quadrant2TextFill", "quadrant3TextFill", "quadrant4TextFill", "personBorder",
        "requirementBorderColor", "requirementTextColor", "relationLabelBackground", "archEdgeColor",
        "archEdgeArrowColor", "archGroupBorderColor",
    ], ink);
    set(&["activationBkgColor", "taskBkgColor", "commitLabelBackground", "tagLabelBackground"], greys[0]);
    set(&["doneTaskBkgColor", "doneTaskBorderColor", "gridColor"], greys[1]);
    for i in 0..12 {
        v.insert(format!("pie{}", i + 1), json!(greys[i % 6]));
        v.insert(format!("cScale{i}"), json!(greys[i % 6]));
        for k in ["cScaleLabel", "cScalePeer", "cScaleInv"] {
            v.insert(format!("{k}{i}"), json!(ink));
        }
    }
    for i in 0..8 {
        v.insert(format!("git{i}"), json!(ink));
        v.insert(format!("gitInv{i}"), json!(paper));
        v.insert(format!("gitBranchLabel{i}"), json!(paper));
        v.insert(format!("fillType{i}"), json!(greys[i % 6]));
        v.insert(format!("actor{i}"), json!(greys[i % 6]));
    }
    v.insert("darkMode".into(), json!(dark));
    v.insert("useGradient".into(), json!(false));
    v.insert("dropShadow".into(), json!("none"));
    v.insert("pieOpacity".into(), json!("1"));
    let mut xy = serde_json::Map::new();
    xy.insert("backgroundColor".into(), json!(paper));
    xy.insert("plotColorPalette".into(), json!(format!("{ink},#888888,{}", greys[1])));
    for k in [
        "titleColor", "xAxisLabelColor", "xAxisTitleColor", "xAxisTickColor", "xAxisLineColor",
        "yAxisLabelColor", "yAxisTitleColor", "yAxisTickColor", "yAxisLineColor",
    ] {
        xy.insert(k.into(), json!(ink));
    }
    v.insert("xyChart".into(), Value::Object(xy));
    Value::Object(v)
}

fn mermaid_engine(cfg: Value) -> merman::MermaidEngine {
    merman::MermaidEngine::new().with_site_config(merman::SourcePresentationConfig::from_value(cfg))
}

/// The position of the `>` that ends the tag at the start of `s`, not counting one inside quotes.
fn tag_end(s: &str) -> Option<usize> {
    let mut quote = None;
    s.char_indices().find_map(|(i, c)| {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => {}
            None if c == '"' || c == '\'' => quote = Some(c),
            None if c == '>' => return Some(i),
            None => {}
        }
        None
    })
}

fn attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    tag.split_once(&format!(" {name}=\""))?.1.split('"').next()
}

/// The character references in `s` as characters, including mermaid's stand-ins for `#60;` and `#lt;`.
fn decode_entities(s: &str) -> String {
    let s = s.replace("ﬂ°°", "&#").replace("ﬂ°", "&").replace("¶ß", ";");
    let mut parts = s.split('&');
    let mut out = parts.next().unwrap_or_default().to_string();
    for part in parts {
        let found = part.split_once(';').and_then(|(name, rest)| {
            let c = match name {
                "amp" => '&',
                "lt" => '<',
                "gt" => '>',
                "quot" => '"',
                "apos" => '\'',
                "nbsp" => '\u{a0}',
                _ => {
                    let n = name.strip_prefix('#')?;
                    let code = match n.strip_prefix(['x', 'X']) {
                        Some(hex) => u32::from_str_radix(hex, 16),
                        None => n.parse(),
                    };
                    char::from_u32(code.ok()?).filter(|c| !c.is_control())?
                }
            };
            Some((c, rest))
        });
        match found {
            Some((c, rest)) => {
                out.push(c);
                out.push_str(rest);
            }
            None => {
                out.push('&');
                out.push_str(part);
            }
        }
    }
    out
}

fn escape_text(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// The text of an HTML label, one entry per line the markup itself breaks.
fn html_text(mut html: &str) -> Vec<String> {
    let mut text = String::new();
    while let Some(start) = html.find('<') {
        text.push_str(&html[..start].replace('\n', " "));
        let Some(end) = tag_end(&html[start..]) else {
            html = "";
            break;
        };
        let name = html[start + 1..start + end].split([' ', '/', '\n']).find(|n| !n.is_empty()).unwrap_or("");
        if matches!(name, "br" | "p" | "div" | "li" | "tr") {
            text.push('\n');
        }
        html = &html[start + end + 1..];
    }
    text.push_str(html);
    decode_entities(&text)
        .split('\n')
        .map(|l| l.split([' ', '\t', '\r']).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" "))
        .filter(|l| !l.is_empty())
        .collect()
}

/// `lines` broken into rows of at most `max` characters. A longer word is split.
fn wrap(lines: &[String], max: usize) -> Vec<String> {
    let mut rows = vec![];
    for line in lines {
        let mut row: Vec<char> = vec![];
        for word in line.split(' ') {
            let mut word: Vec<char> = word.chars().collect();
            if !row.is_empty() && row.len() + 1 + word.len() > max {
                rows.push(row.drain(..).collect());
            }
            if !row.is_empty() {
                row.push(' ');
            }
            while word.len() > max {
                rows.push(word.drain(..max).collect());
            }
            row.append(&mut word);
        }
        rows.push(row.into_iter().collect());
    }
    rows
}

/// Whether `value` is a color and nothing that could refer to anything else.
fn is_plain_color(value: &str) -> bool {
    value.chars().all(|c| c.is_ascii_alphanumeric() || "#(),.% -!".contains(c)) && !value.to_ascii_lowercase().contains("url(")
}

/// An SVG `<text>` holding what the `<foreignObject>` with this opening tag and content showed.
/// `anchor` says which edge of the box the text hangs from. `data-width` is the room it has; the UI
/// narrows a line the font draws wider than that.
fn svg_label(tag: &str, html: &str, anchor: &str, kanban: bool, card: bool) -> String {
    let lines = html_text(html);
    if lines.is_empty() {
        return String::new();
    }
    // Settings are read from the markup alone: the text may say anything.
    let tags: String = html.match_indices('<').filter_map(|(i, _)| tag_end(&html[i..]).map(|e| &html[i..=i + e])).collect();
    let number = |name| attr(tag, name).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
    let (x, y, width, height) = (number("x"), number("y"), number("width"), number("height"));
    let room = tags
        .split_once("max-width: ")
        .and_then(|(_, v)| v.split_once("px")?.0.parse::<f64>().ok())
        .unwrap_or(width)
        - if kanban { 10.0 } else { 0.0 };
    // As many rows as the box was sized for. 24px is a line, 7.5px an average character; Venn
    // text is larger.
    let em = if tag.contains("venn-text") { 10.0 } else { 7.5 };
    let allowed = ((height / 24.0).round() as usize).max(lines.len());
    let mut max = ((room / em) as usize).max(1);
    // A kanban card is as tall as the rows merman made, so wrapped text is spread over that many.
    if card && lines.len() == 1 {
        let longest = lines.iter().flat_map(|l| l.split(' ')).map(|w| w.chars().count()).max();
        max = longest.unwrap_or(1).min(max);
    }
    // No narrower than this can fit, and a long text would take many tries to get there.
    if allowed > 1 {
        max = max.max(lines.iter().map(|l| l.chars().count()).sum::<usize>() / allowed);
    }
    let mut rows = if allowed > 1 { wrap(&lines, max) } else { lines.clone() };
    while rows.len() > allowed {
        max += 1;
        rows = wrap(&lines, max);
    }
    let x = match anchor {
        "start" => x,
        "end" => x + width,
        _ => x + width / 2.0,
    };
    let color = tags
        .match_indices("color:")
        .find(|(i, _)| tags[..*i].ends_with(['"', ';', ' ']))
        .and_then(|(i, m)| tags[i + m.len()..].split([';', '"']).next())
        .filter(|c| is_plain_color(c))
        .map_or_else(String::new, |c| format!(r#" style="fill:{}""#, c.replace("!important", "").trim()));
    // Text on an architecture icon is white, as merman styles it.
    let (class, color) = match tags.contains(r#"class="node-icon-text""#) {
        true => (r#" class="icon-text""#, r#" style="fill:#fff""#.to_string()),
        false => ("", color),
    };
    let mut out = format!(
        r#"<text{class} x="{x}" y="{}" text-anchor="{anchor}" dominant-baseline="central" data-width="{room}"{color}>"#,
        y + height / 2.0
    );
    for (i, row) in rows.iter().enumerate() {
        let dy = if i == 0 { 0.0 - 0.75 * (rows.len() - 1) as f64 } else { 1.5 };
        out.push_str(&format!(r#"<tspan x="{x}" dy="{dy}em">{}</tspan>"#, escape_text(row)));
    }
    out.push_str("</text>");
    out
}

/// Replaces every `<foreignObject>`, which holds HTML, with plain SVG text. merman writes some
/// whatever `htmlLabels` says.
fn plain_labels(svg: &str) -> String {
    const OPEN: &str = "<foreignObject";
    const CLOSE: &str = "</foreignObject>";
    let kanban = svg.contains(r#"aria-roledescription="kanban""#);
    let mut out = String::with_capacity(svg.len());
    let mut rest = svg;
    // Which label of a kanban card this is: title, ticket, assignee.
    let mut nth = 0;
    while let Some(start) = rest.find(OPEN) {
        let before = &rest[..start];
        if before.contains(r#"<g class="node "#) {
            nth = 0;
        }
        out.push_str(before);
        rest = &rest[start..];
        let Some(end) = tag_end(rest) else {
            return out;
        };
        let tag = &rest[..end];
        rest = &rest[end + 1..];
        let mut html = "";
        if !tag.ends_with('/') {
            let close = rest.find(CLOSE).unwrap_or(rest.len());
            html = &rest[..close];
            rest = rest.get(close + CLOSE.len()..).unwrap_or("");
        }
        nth += 1;
        // A `<switch>` carries a one-line SVG copy of the label; this one, which wraps, replaces it.
        if out.ends_with("<switch>") {
            rest = &rest[rest.find("</switch>").unwrap_or(0)..];
        }
        // Kanban card labels hug one side. Everything else is centered.
        let in_card = kanban && out.rfind(r#"<g class="node "#) > out.rfind(r#"class="cluster-label""#);
        let anchor = match (in_card, nth) {
            (false, _) => "middle",
            (true, 3) => "end",
            (true, _) => "start",
        };
        out.push_str(&svg_label(tag, html, anchor, kanban, in_card));
    }
    out.push_str(rest);
    out
}

/// `theme` is the app's diagram theme: `flat`, `hand` or `default`. A diagram's own theme or look
/// wins over it.
fn render_mermaid(src: &str, dark: bool, theme: &str) -> Result<Diagram, String> {
    let src = src.to_string();
    let (hand, default) = (theme == "hand", theme == "default");
    std::panic::catch_unwind(move || {
        // What the diagram itself asks for. A source that does not parse fails in the renderer below.
        let meta = mermaid_engine(mermaid_config(false)).parse_metadata_sync(&src).ok();
        let meta = meta.as_ref();
        let authored = meta.map(|m| m.config.as_value());
        // merman copies a lone `fontFamily` into `themeVariables`; that is not a choice of colors.
        let themed = authored.is_some_and(|a| {
            a.get("theme").is_some()
                || a["themeVariables"]
                    .as_object()
                    .is_some_and(|v| v.keys().any(|k| k != "fontFamily" || a.get("fontFamily").is_none()))
        });
        let card = meta.filter(|_| themed).map(|m| {
            m.effective_config.as_config().get_str("themeVariables.background").unwrap_or("white").to_string()
        });
        let look = authored.and_then(|a| a["look"].as_str());
        let sketch = !themed && look.map_or(hand, |look| look == "handDrawn" || look == "sketch");
        // On white in both app modes, like any diagram that keeps its theme's colors.
        let stock = default && !themed && look.is_none();
        let card = card.or_else(|| stock.then(|| "white".to_string()));
        let cfg = if themed {
            // A themed diagram starts from the light theme, so it looks the same in both app modes.
            mermaid_config(false)
        } else if sketch {
            // The UI does the drawing, so merman must not apply its own hand-drawn look as well:
            // redrawing that gives solid dark blocks.
            let mut cfg = mermaid_config(dark);
            cfg["secure"] = json!(["htmlLabels", "look"]);
            cfg
        } else if stock {
            stock_config()
        } else {
            let mut cfg = mermaid_config(dark);
            cfg["theme"] = json!("base");
            cfg["look"] = json!("classic");
            cfg["themeVariables"] = flat_palette(dark);
            cfg
        };
        let out = merman::Renderer::new().with_presentation_engine(mermaid_engine(cfg)).render_svg(&src);
        out.map(|o| Diagram { svg: plain_labels(o.svg()), card, sketch }).map_err(|e| e.to_string())
    })
    .map_err(|_| "renderer panicked".to_string())?
}

impl Host {
    pub fn new(proxy: Proxy, startup: Arc<Mutex<Vec<String>>>) -> Self {
        Host { proxy, startup, documents: Default::default(), folder: Default::default(), search: Default::default() }
    }

    fn reply(&self, id: &Value, result: Value) {
        let js = format!("window.__host.resolve({}, {})", id, result);
        let _ = self.proxy.send_event(UserEvent::Eval(js));
    }

    /// Notes `path` as a document if reading or saving it worked.
    fn remember(&self, path: String, result: Value) -> Value {
        if result["ok"] == true {
            self.documents.lock().unwrap().insert(path);
        }
        result
    }

    /// The sidebar's file actions.
    fn file_action(&self, cmd: &str, msg: &Value) -> Value {
        let s = |k: &str| msg[k].as_str().unwrap_or("");
        let root = self.folder.lock().unwrap().clone();
        let path = s("path");
        let done = match cmd {
            "fs_new" => fileops::create(&root, s("dir"), s("name"), msg["folder"] == true).map(Some),
            "fs_rename" => fileops::rename(&root, path, s("name")).map(Some),
            "fs_delete" => fileops::delete(&root, path).map(|()| None),
            _ => fileops::reveal(&root, path).map(|()| None),
        };
        match done {
            Ok(path) => json!({ "ok": true, "path": path }),
            Err(error) => json!({ "ok": false, "error": error }),
        }
    }

    pub fn handle(&self, body: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(body) else { return };
        // Also on the calling thread, so the newest button position wins.
        if let Some(a) = window_action(&msg) {
            let _ = self.proxy.send_event(UserEvent::Window(a));
            return;
        }
        let this = self.clone();
        let cmd = msg["cmd"].as_str().unwrap_or("").to_string();
        if save_state(&store::data_dir(), &cmd, &msg) {
            return;
        }
        // Here rather than on the thread below, so that a file action sent next already sees it.
        if cmd == "watch_folder" {
            *self.folder.lock().unwrap() = msg["path"].as_str().unwrap_or("").to_string();
        }
        // Counted here too, so that the newest search is the one that carries on.
        let generation = matches!(cmd.as_str(), "search" | "search_cancel")
            .then(|| self.search.fetch_add(1, Ordering::SeqCst) + 1);
        let folder = (cmd == "search").then(|| self.folder.lock().unwrap().clone());
        // Each other command runs on its own thread so slow I/O or dialogs never block the UI loop.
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
                "diagram_font" => json!(base64(DIAGRAM_FONT)),
                "save_svg" => {
                    let (dir, name) = diagram_suggestion(&this.documents.lock().unwrap(), &s("doc"));
                    save_svg(msg["svg"].as_str().unwrap_or(""), || {
                        save_dialog_of_type("SVG image", "svg", &name, dir.as_deref())
                    })
                }
                "export_image" => export_image(&s("path"), store::MAX_IMAGE),
                "math_css" => json!(math_css()),
                "export_html" => {
                    let documents = this.documents.lock().unwrap().clone();
                    save_html(msg["html"].as_str().unwrap_or(""), || export_dialog(&documents, &s("doc"), "Web page", "html"))
                }
                "export_pdf" => {
                    let documents = this.documents.lock().unwrap().clone();
                    save_pdf(
                        || export_dialog(&documents, &s("doc"), "PDF document", "pdf"),
                        // WebView2 prints on the window's thread; wait here for it to finish.
                        |path| {
                            let (done, result) = std::sync::mpsc::channel();
                            let _ = this.proxy.send_event(UserEvent::PrintPdf(path.to_path_buf(), done));
                            result.recv().map_err(|_| "the window closed".to_string())?
                        },
                    )
                }
                "read_file" => this.remember(s("path"), read_file(&s("path"))),
                "write_file" => {
                    let bom = msg["bom"].as_bool().unwrap_or(false);
                    this.remember(s("path"), write_file(&s("path"), &s("text"), bom, msg["expect"].as_f64()))
                }
                "save_image" => {
                    // A copy, so that writing a large image does not hold up other commands.
                    let documents = this.documents.lock().unwrap().clone();
                    save_image(&documents, &s("doc"), msg["data"].as_str().unwrap_or(""))
                }
                "fs_new" | "fs_rename" | "fs_delete" | "fs_reveal" => this.file_action(&cmd, &msg),
                "stat" => stat(&s("path")),
                "gone" => json!(is_gone(&s("path"))),
                "new_file" => json!({ "error": new_file_error(&s("path")) }),
                "list_dir" => list_dir(&s("path")),
                "list_articles" => json!(list_articles(&s("path"))),
                "search" => search::search(&folder.unwrap_or_default(), &s("query"), &msg["open"], &|| {
                    Some(this.search.load(Ordering::SeqCst)) != generation
                }),
                "search_cancel" => json!(null),
                "watch_folder" => {
                    watch_folder(s("path"), this.proxy.clone());
                    json!(null)
                }
                "mermaid" => {
                    let flag = |k: &str| msg[k].as_bool().unwrap_or(false);
                    match render_mermaid(&s("src"), flag("dark"), &s("theme")) {
                        Ok(d) => json!({ "ok": true, "svg": d.svg, "card": d.card, "sketch": d.sketch }),
                        Err(e) => json!({ "ok": false, "error": e }),
                    }
                }
                "open_external" => {
                    let u = s("url");
                    if is_external_url(&u) {
                        let _ = std::process::Command::new("rundll32")
                            .args(["url.dll,FileProtocolHandler", &u])
                            .spawn();
                    }
                    json!(null)
                }
                "session_load" => json!(store::restore_session(&store::data_dir())),
                "recovery_read" => read_recovery(&store::recovery_dir(), &s("rid")),
                _ => json!({ "ok": false, "error": "unknown command" }),
            };
            if !id.is_null() {
                this.reply(&id, result);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::TempDir;

    fn s(p: &std::path::Path) -> &str {
        p.to_str().unwrap()
    }

    #[test]
    fn an_exported_image_passes_the_same_checks_as_a_shown_one() {
        let dir = TempDir::new();
        let file = dir.file("a.png", "12345");
        assert_eq!(export_image(s(&file), 5)["url"], "data:image/png;base64,MTIzNDU=");
        assert_eq!(export_image(s(&file), 4)["ok"], false, "over the size limit");
        let other = dir.file("a.txt", "x");
        for refused in [s(&other), r"\\server\share\a.png", "a.png", r"C:\x\a.png:stream", "http://e.example/a.png"] {
            assert_eq!(export_image(refused, 100), json!({ "ok": false }), "{refused}");
        }
    }

    #[test]
    fn the_math_styles_carry_their_fonts() {
        let css = math_css();
        assert!(css.contains("url(data:font/woff2;base64,"));
        assert_eq!(css.matches("url(").count(), css.matches("url(data:").count());
    }

    #[test]
    fn an_export_suggests_a_name_beside_a_known_document() {
        let documents = HashSet::from([r"C:\docs\a.md".to_string()]);
        let (folder, name) = export_suggestion(&documents, r"C:\docs\a.md", "pdf");
        assert_eq!((folder.as_deref(), name.as_str()), (Some(Path::new(r"C:\docs")), "a.pdf"));
        assert_eq!(export_suggestion(&documents, r"C:\other\b.md", "html"), (None, "document.html".to_string()));
    }

    #[test]
    fn html_is_saved_only_where_the_dialog_says_and_under_its_own_extension() {
        let dir = TempDir::new();
        let page = "<!doctype html><p>x</p>";
        let out = dir.path().join("a.html");
        assert_eq!(save_html(page, || Some(out.clone())), json!({ "ok": true, "saved": true }));
        assert_eq!(std::fs::read_to_string(&out).unwrap(), page);
        assert_eq!(save_html(page, || None), json!({ "ok": true, "saved": false }));
        let md = dir.file("a.md", "keep");
        assert_eq!(save_html(page, || Some(md.clone()))["ok"], false);
        assert_eq!(std::fs::read_to_string(&md).unwrap(), "keep");
        assert_eq!(save_html("<p>", || panic!("no dialog for something else"))["ok"], false);
    }

    #[test]
    fn a_failed_pdf_leaves_the_old_file() {
        let dir = TempDir::new();
        let out = dir.file("a.pdf", "old");
        let failed = save_pdf(
            || Some(out.clone()),
            |tmp| {
                std::fs::write(tmp, "half").unwrap();
                Err("no".into())
            },
        );
        assert_eq!(failed, json!({ "ok": false, "error": "no" }));
        assert_eq!(std::fs::read_to_string(&out).unwrap(), "old");
        assert_eq!(dir.names(), ["a.pdf"]);
        let done = save_pdf(|| Some(out.clone()), |tmp| std::fs::write(tmp, "new").map_err(|e| e.to_string()));
        assert_eq!(done, json!({ "ok": true, "saved": true }));
        assert_eq!(std::fs::read_to_string(&out).unwrap(), "new");
        assert_eq!(dir.names(), ["a.pdf"]);
        assert_eq!(save_pdf(|| None, |_| panic!("nothing chosen"))["saved"], false);
    }

    /// No waiting or joining: each file must be there as soon as the call returns.
    #[test]
    fn state_is_saved_before_the_next_command_is_read() {
        let t = TempDir::new();
        let recovery = t.path().join("recovery");
        assert!(save_state(t.path(), "recovery_write", &json!({ "rid": "a1", "text": "unsaved" })));
        assert_eq!(read_recovery(&recovery, "a1"), json!({ "ok": true, "text": "unsaved" }));
        assert!(save_state(t.path(), "session_save", &json!({ "json": "{}" })));
        assert_eq!(store::load_session(t.path()).as_deref(), Some("{}"));
        assert!(save_state(t.path(), "recovery_gc", &json!({ "keep": [] })));
        assert_eq!(read_recovery(&recovery, "a1"), json!({ "ok": true, "text": null }));
        assert!(!save_state(t.path(), "read_file", &json!({})));
    }

    #[test]
    fn title_bar_commands() {
        let rect = window_action(&json!({ "cmd": "max_rect", "x": 10.4, "y": 0, "w": 66, "h": 57.0 }));
        assert!(matches!(rect, Some(WindowAction::MaximizeRect([10, 0, 66, 57]))));
        assert!(matches!(window_action(&json!({ "cmd": "close_window" })), Some(WindowAction::Close)));
        assert!(window_action(&json!({ "cmd": "max_rect", "x": 1 })).is_none());
        assert!(window_action(&json!({ "cmd": "read_file" })).is_none());
    }

    #[test]
    fn zoom_is_applied_only_within_its_range() {
        for f in [0.5, 1.25, 2.0] {
            let a = window_action(&json!({ "cmd": "set_zoom", "factor": f }));
            assert!(matches!(a, Some(WindowAction::Zoom(z)) if z == f));
        }
        for bad in [json!(0.1), json!(9), json!("2"), json!(null)] {
            assert!(window_action(&json!({ "cmd": "set_zoom", "factor": bad })).is_none());
        }
    }

    #[test]
    fn percent_decode_handles_escapes_and_leaves_malformed_ones() {
        assert_eq!(percent_decode("C%3A%5Ca%20b.png"), r"C:\a b.png");
        assert_eq!(percent_decode("caf%C3%A9"), "café");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz%4"), "%zz%4");
    }

    #[test]
    fn serve_local_image_serves_images_only() {
        let t = TempDir::new();
        let png = t.file("a b.PNG", b"img");
        let enc = s(&png).replace(' ', "%20");
        assert_eq!(serve_local_image(&enc), Some(("image/png", b"img".to_vec())));
        assert_eq!(serve_local_image(s(&t.file("v.svg", "<svg/>"))).unwrap().0, "image/svg+xml");
        assert_eq!(serve_local_image(s(&t.file("note.md", "x"))), None);
        assert_eq!(serve_local_image(s(&t.file("noext", "x"))), None);
        assert_eq!(serve_local_image(s(&t.path().join("missing.png"))), None);
    }

    #[test]
    fn serve_local_image_wants_a_drive_letter_path() {
        let t = TempDir::new();
        let png = t.file("a.png", b"img");
        // The same local file, spelled as a device path.
        assert_eq!(serve_local_image(&format!(r"\\?\{}", s(&png))), None);
        assert!(serve_local_image(&s(&png).replace('\\', "/")).is_some());
    }

    #[test]
    fn image_requests_accept_drive_letter_paths() {
        for yes in [
            r"C:\a.png",
            "d:/p/a.png",
            r"C:\d/..\e\.\a b.png",
            r"C:\d\\a.png",
            "C%3A%5Cd%5Ca.png",
            r"C:\console\com10.png",
        ] {
            assert!(image_request(yes).is_some(), "{yes}");
        }
    }

    /// Only the path check runs here: nothing is opened.
    #[test]
    fn image_requests_refuse_everything_else() {
        for no in [
            r"\\host.invalid\s\a.png",
            "//host.invalid/s/a.png",
            r"\/host.invalid/s/a.png",
            r"/\host.invalid/s/a.png",
            "%5C%5Chost.invalid%5Cs%5Ca.png",
            "%5c%2Fhost.invalid%2fs%5ca.png",
            r"\\?\C:\a.png",
            r"\\?\UNC\host.invalid\s\a.png",
            r"\\?\Volume{0}\a.png",
            r"\\.\pipe\a.png",
            r"\\.\C:\a.png",
            r"\??\C:\a.png",
            r"\??\UNC\host.invalid\s\a.png",
            "%255C%255Chost.invalid%255Cs%255Ca.png",
            r"UNC\host.invalid\s\a.png",
            r"\a.png",
            "a.png",
            "C:a.png",
            r"C:\a.txt:b.png",
            r"C:\d\NUL.png",
            r"C:\d\con .x.png",
            r"C:\d\COM1.png",
            "C:/d/lpt%C2%B9.png",
            r"C:\aux\..\CONOUT$.png",
            " C:\\a.png",
            "",
        ] {
            assert_eq!(image_request(no), None, "{no}");
        }
    }

    const DISK: &str = r"\Device\HarddiskVolume1";
    const SHARE: &str = r"\Device\LanmanRedirector\;Z:0\host.invalid\s";

    /// `real_path` over made-up drives and links, so nothing is opened. C: and D: are disks, Z: is
    /// mapped, S: and T: are `subst` drives. Also gives every name that was looked at.
    fn walk(path: &str, links: &[(&str, &str)]) -> (Option<String>, Vec<String>) {
        let seen = std::cell::RefCell::new(vec![]);
        let device = |letter: char| match letter.to_ascii_uppercase() {
            'C' | 'D' => Some(DISK.to_string()),
            'Z' => Some(SHARE.to_string()),
            'S' => Some(r"\??\C:\sub".to_string()),
            'T' => Some(r"\??\UNC\host.invalid\s".to_string()),
            _ => None,
        };
        let link = |p: &Path| {
            let p = s(p).strip_prefix(r"\\?\").unwrap().to_string();
            seen.borrow_mut().push(p.clone());
            Ok(links.iter().find(|(from, _)| *from == p).map(|(_, to)| PathBuf::from(to)))
        };
        let end = real_path(path, device, link).map(|p| s(&p).strip_prefix(r"\\?\").unwrap().to_string());
        (end, seen.into_inner())
    }

    const PNG: &str = "iVBORw0KGgo="; // the signature alone

    const SVG: &str = "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>";

    #[test]
    fn a_diagram_is_written_only_where_the_dialog_says() {
        let dir = crate::testutil::TempDir::new();
        let chosen = dir.path().join("chosen.svg");
        assert_eq!(save_svg(SVG, || Some(chosen.clone())), json!({ "ok": true, "saved": true }));
        assert_eq!(std::fs::read_to_string(&chosen).unwrap(), SVG);
        assert_eq!(dir.names(), ["chosen.svg"]);
        assert_eq!(save_svg(SVG, || None), json!({ "ok": true, "saved": false }));
        assert_eq!(dir.names(), ["chosen.svg"]);
    }

    #[test]
    fn a_diagram_is_not_saved_over_other_kinds_of_file() {
        let dir = crate::testutil::TempDir::new();
        let file = dir.file("notes.md", "mine");
        for path in [file.clone(), dir.path().join("noext")] {
            assert_eq!(save_svg(SVG, || Some(path.clone()))["ok"], false);
        }
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "mine");
        assert_eq!(dir.names(), ["notes.md"]);
    }

    /// The handler is asked as the dialog would ask it; no dialog is shown.
    #[test]
    fn a_save_dialog_never_asks_to_replace_another_kind_of_file() {
        let dir = crate::testutil::TempDir::new();
        let shown = dir.path().join("shown");
        std::fs::create_dir(&shown).unwrap();
        // SAFETY: COM stays up until the thread ends, and the objects are used on this thread alone.
        unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
            let item = |path: &Path| -> IShellItem { SHCreateItemFromParsingName(&HSTRING::from(path.as_os_str()), None).unwrap() };
            let folder_of = |dialog: &IFileSaveDialog| {
                let name = dialog.GetFolder().unwrap().GetDisplayName(SIGDN_FILESYSPATH).unwrap();
                let path = std::fs::canonicalize(name.to_string().unwrap()).unwrap();
                CoTaskMemFree(Some(name.0.cast_const().cast()));
                path
            };
            for (ext, file, answer, renamed) in [
                ("svg", "notes.md", FDEOR_REFUSE, "notes.md.svg"),
                ("svg", "noext", FDEOR_REFUSE, "noext.svg"),
                ("svg", "old.SVG", FDEOR_DEFAULT, "typed"),
                ("html", "page.md", FDEOR_REFUSE, "page.md.html"),
                ("html", "old.html", FDEOR_DEFAULT, "typed"),
                ("pdf", "paper.md", FDEOR_REFUSE, "paper.md.pdf"),
                ("pdf", "old.pdf", FDEOR_DEFAULT, "typed"),
            ] {
                let dialog: IFileSaveDialog = CoCreateInstance(&FileSaveDialog, None, CLSCTX_ALL).unwrap();
                dialog.SetFolder(&item(&shown)).unwrap();
                dialog.SetFileName(&HSTRING::from("typed")).unwrap();
                // The file is in another folder than the one the dialog shows.
                let events = IFileDialogEvents::from(OnlyReplace(ext));
                assert_eq!(events.OnOverwrite(&dialog, &item(&dir.file(file, "mine"))).unwrap(), answer, "{file}");
                assert_eq!(dialog.GetFileName().unwrap().to_string().unwrap(), renamed);
                // Only a refusal moves the dialog, to where the typed file is.
                let folder = if answer == FDEOR_REFUSE { dir.path() } else { shown.as_path() };
                assert_eq!(folder_of(&dialog), std::fs::canonicalize(folder).unwrap(), "{file}");
            }
        }
    }

    #[test]
    fn no_dialog_opens_for_what_is_not_a_diagram() {
        let huge = format!("<svg {}", "a".repeat(MAX_SVG));
        for svg in ["", "<html>", huge.as_str()] {
            assert_eq!(save_svg(svg, || panic!("asked"))["ok"], false);
        }
    }

    #[test]
    fn the_suggested_name_follows_an_open_document() {
        let doc = r"C:\notes\plan.md";
        let open = HashSet::from([doc.to_string()]);
        assert_eq!(diagram_suggestion(&open, doc), (Some(PathBuf::from(r"C:\notes")), "plan-diagram.svg".into()));
        for other in ["", r"C:\elsewhere\x.md"] {
            assert_eq!(diagram_suggestion(&open, other), (None, "diagram.svg".into()));
        }
    }

    #[test]
    fn the_font_is_sent_as_base64() {
        for data in [&b""[..], b"a", b"ab", b"abc", DIAGRAM_FONT] {
            assert_eq!(store::decode_base64(&base64(data)).as_deref(), Some(data));
        }
        assert_eq!(base64(b"ab"), "YWI=");
    }

    fn paste(doc: &Path, data: &str) -> Value {
        save_image(&HashSet::from([s(doc).to_string()]), s(doc), data)
    }

    /// The names in `dir` other than the document and folders.
    fn images(dir: &Path) -> Vec<String> {
        let names = std::fs::read_dir(dir).unwrap().flatten();
        names.filter(|e| e.file_name().to_string_lossy().starts_with("image-")).map(|e| e.file_name().to_string_lossy().into_owned()).collect()
    }

    #[test]
    fn a_pasted_image_is_saved_beside_the_document() {
        let t = TempDir::new();
        let doc = t.file("a note.md", "x");
        let mut links = HashSet::new();
        for _ in 0..3 {
            let r = paste(&doc, PNG);
            let link = r["link"].as_str().unwrap_or_else(|| panic!("{r}")).to_string();
            assert!(link.starts_with("image-") && link.ends_with(".png"), "{link}");
            assert_eq!(std::fs::read(t.path().join(&link)).unwrap(), b"\x89PNG\r\n\x1a\n");
            assert!(serve_local_image(s(&t.path().join(&link))).is_some());
            links.insert(link);
        }
        assert_eq!(links.len(), 3);
    }

    #[test]
    fn a_pasted_image_goes_into_an_assets_folder_that_is_there() {
        let t = TempDir::new();
        let doc = t.file("a.md", "x");
        std::fs::create_dir(t.path().join("assets")).unwrap();
        let r = paste(&doc, PNG);
        let link = r["link"].as_str().unwrap_or_else(|| panic!("{r}"));
        assert!(link.starts_with("assets/image-"), "{link}");
        assert!(t.path().join(link).is_file());
        assert!(images(t.path()).is_empty());
        // A file of that name is not a folder to save in.
        let other = t.file(r"b\b.md", "x");
        t.file(r"b\assets", "x");
        assert!(paste(&other, PNG)["link"].as_str().unwrap().starts_with("image-"));
    }

    #[test]
    fn an_assets_link_may_not_leave_the_document_folder() {
        let t = TempDir::new();
        let doc = t.file(r"doc\a.md", "x");
        let outside = t.path().join("outside");
        std::fs::create_dir(&outside).unwrap();
        let assets = t.path().join(r"doc\assets");
        junction(&assets, &outside);
        assert_eq!(paste(&doc, PNG)["ok"], false);
        assert!(images(&outside).is_empty() && images(&t.path().join("doc")).is_empty());
        // One that stays inside is followed.
        std::fs::remove_dir(&assets).unwrap();
        let inside = t.path().join(r"doc\pictures");
        std::fs::create_dir(&inside).unwrap();
        junction(&assets, &inside);
        assert_eq!(paste(&doc, PNG)["ok"], true);
        assert_eq!(images(&inside).len(), 1);
        // And so is a document folder that is itself reached through a link.
        junction(&t.path().join("way"), &t.path().join("doc"));
        assert_eq!(paste(&t.path().join(r"way\a.md"), PNG)["ok"], true);
        assert_eq!(images(&inside).len(), 2);
    }

    /// Runs where symbolic links may be created (Developer Mode, or as administrator).
    #[test]
    fn an_assets_link_to_a_share_is_refused() {
        let t = TempDir::new();
        let doc = t.file("a.md", "x");
        // Making the link does not contact the target.
        if let Err(e) = std::os::windows::fs::symlink_dir(r"\\host.invalid\s", t.path().join("assets")) {
            assert_eq!(e.raw_os_error(), Some(1314), "{e}");
            return eprintln!("skipped: symbolic links need Developer Mode or elevation");
        }
        assert_eq!(paste(&doc, PNG)["ok"], false);
        assert!(images(t.path()).is_empty());
    }

    #[test]
    fn a_paste_writes_only_images_for_open_documents() {
        let t = TempDir::new();
        let doc = t.file("a.md", "x");
        assert_eq!(save_image(&HashSet::new(), s(&doc), PNG)["ok"], false);
        // "<svg/>" and plain text, then damaged data.
        for data in ["PHN2Zy8+", "aGVsbG8=", "", "not base64"] {
            assert_eq!(paste(&doc, data)["ok"], false, "{data}");
        }
        let big = "A".repeat(store::MAX_IMAGE.div_ceil(3) * 4 + 4);
        assert_eq!(paste(&doc, &big)["error"], "the image is larger than 32 MB");
        // A document that was never saved or has gone.
        assert_eq!(paste(&t.path().join("new.md"), PNG)["ok"], false);
        assert_eq!(t.names(), ["a.md"]);
    }

    /// Refused from the text of the path alone: nothing is contacted.
    #[test]
    fn a_paste_is_refused_for_documents_off_a_drive_letter() {
        for doc in [r"\\host.invalid\s\a.md", r"\\?\UNC\host.invalid\s\a.md", r"\\?\C:\a.md", "a.md", r"C:\a.md:b"] {
            assert_eq!(paste(Path::new(doc), PNG)["ok"], false, "{doc}");
        }
    }

    #[test]
    fn linked_paths_resolve_to_where_they_lead() {
        let links = [
            (r"C:\a\abs", r"D:\pics"),
            (r"C:\a\rel", r"..\b"),
            (r"C:\a\rooted", r"\b"),
            (r"C:\a\verbatim", r"\\?\D:\pics"),
            (r"C:\a\mount", r"\\?\Volume{0a1b-2c}\"),
            (r"C:\b\next", r"C:\a\abs"),
        ];
        for (path, end) in [
            (r"C:\a\x.png", r"C:\a\x.png"),
            (r"C:\a\abs\x.png", r"D:\pics\x.png"),
            (r"C:\a\rel\x.png", r"C:\b\x.png"),
            (r"C:\a\rooted\x.png", r"C:\b\x.png"),
            (r"C:\a\verbatim\x.png", r"D:\pics\x.png"),
            (r"C:\a\mount\x.png", r"Volume{0a1b-2c}\x.png"),
            (r"C:\a\rel\next\x.png", r"D:\pics\x.png"),
            (r"S:\x.png", r"C:\sub\x.png"),
            // A mapped drive named by the request itself, and links that stay on it.
            (r"Z:\a\x.png", r"Z:\a\x.png"),
        ] {
            assert_eq!(walk(path, &links).0.as_deref(), Some(end), "{path}");
        }
        assert_eq!(walk(r"Z:\l\x.png", &[(r"Z:\l", "m")]).0.as_deref(), Some(r"Z:\m\x.png"));
    }

    #[test]
    fn linked_paths_leading_elsewhere_are_refused_unvisited() {
        for target in [
            r"\\host.invalid\s",
            "//host.invalid/s",
            r"\/host.invalid/s",
            r"\\?\UNC\host.invalid\s",
            r"\??\UNC\host.invalid\s",
            r"\\?\GLOBALROOT\Device\Mup\host.invalid\s",
            r"\\.\pipe\a",
            r"\\?\Volume{x}\a",
            r"Z:\a",
            r"T:\a",
            r"Q:\a",
            "C:a",
            r"a.txt:b",
            r"C:\d\NUL",
        ] {
            // Both directly and at the end of a chain.
            for links in [vec![(r"C:\l", target)], vec![(r"C:\l", r"C:\m"), (r"C:\m", target)]] {
                let (end, seen) = walk(r"C:\l\x.png", &links);
                assert_eq!(end, None, "{target}");
                assert!(seen.iter().all(|p| p == r"C:\l" || p == r"C:\m"), "{target}: {seen:?}");
            }
        }
        assert_eq!(walk(r"T:\x.png", &[]), (None, vec![]));
    }

    #[test]
    fn a_loop_of_links_is_refused() {
        assert_eq!(walk(r"C:\l\x.png", &[(r"C:\l", r"C:\m"), (r"C:\m", "l")]).0, None);
    }

    #[test]
    fn a_name_that_cannot_be_inspected_is_refused() {
        let denied = |_: &Path| Err(std::io::ErrorKind::PermissionDenied.into());
        assert_eq!(real_path(r"C:\a.png", |_| Some(DISK.to_string()), denied), None);
    }

    /// Junctions need no special rights, unlike symbolic links.
    fn junction(link: &Path, target: &Path) {
        let out = std::process::Command::new("cmd").args(["/c", "mklink", "/J", s(link), s(target)]).output().unwrap();
        assert!(out.status.success(), "{out:?}");
    }

    #[test]
    fn images_load_through_local_junctions() {
        let t = TempDir::new();
        let png = t.file(r"real\a.png", b"img");
        junction(&t.path().join("one"), png.parent().unwrap());
        junction(&t.path().join("two"), &t.path().join("one"));
        let got = Some(("image/png", b"img".to_vec()));
        assert_eq!(serve_local_image(s(&t.path().join(r"two\a.png"))), got);
        // As written by a document in a sibling folder.
        t.file(r"doc\d.md", "x");
        assert_eq!(serve_local_image(s(&t.path().join(r"doc\..\one\a.png"))), got);
    }

    /// Runs where symbolic links may be created (Developer Mode, or as administrator).
    #[test]
    fn symbolic_links_are_followed_only_to_local_places() {
        use std::os::windows::fs::{symlink_dir, symlink_file};
        let t = TempDir::new();
        t.file(r"real\a.png", b"img");
        if let Err(e) = symlink_dir("real", t.path().join("near")) {
            // CI has the right, so there this must not be skipped.
            assert!(std::env::var_os("CI").is_none(), "{e}");
            return;
        }
        symlink_file(r"near\a.png", t.path().join("b.png")).unwrap();
        assert!(serve_local_image(s(&t.path().join("b.png"))).is_some());
        // Creating a link does not visit its target, and `.invalid` names never resolve.
        symlink_dir(r"\\host.invalid\s", t.path().join("far")).unwrap();
        symlink_file(r"far\a.png", t.path().join("c.png")).unwrap();
        for no in [r"far\a.png", "c.png"] {
            let path = t.path().join(no);
            assert_eq!(real_path(s(&path), drive_device, link_target), None, "{no}");
            assert_eq!(serve_local_image(s(&path)), None, "{no}");
        }
    }

    #[test]
    fn markdown_like_names() {
        for yes in ["a.md", "A.MARKDOWN", "b.mdown", "c.mkd", "d.txt"] {
            assert!(is_md_like(yes), "{yes}");
        }
        for no in ["a.mdx", "md", "a.md.bak", "a.png"] {
            assert!(!is_md_like(no), "{no}");
        }
    }

    #[test]
    fn read_file_strips_the_bom_and_reports_errors() {
        let t = TempDir::new();
        let r = read_file(s(&t.file("a.md", "\u{feff}hi\r\n")));
        assert_eq!(r["ok"], true);
        assert_eq!(r["text"], "hi\r\n");
        assert_eq!(r["bom"], true);
        assert!(r["mtime"].as_f64().unwrap() > 0.0);
        let missing = read_file(s(&t.path().join("none.md")));
        assert_eq!((&missing["ok"], &missing["missing"]), (&json!(false), &json!(true)));
        assert_eq!(read_file(s(t.path()))["missing"], false);
        assert!(missing["error"].is_string());
    }

    #[test]
    fn a_bom_is_kept_through_open_and_save() {
        let t = TempDir::new();
        for data in ["\u{feff}# Caf\u{e9}\r\n", "# Caf\u{e9}\r\n", "\u{feff}", "\u{feff}\u{feff}two", ""] {
            let p = t.file("a.md", data);
            let r = read_file(s(&p));
            assert_eq!(r["ok"], true, "{data:?}");
            assert_eq!(write_file(s(&p), r["text"].as_str().unwrap(), r["bom"].as_bool().unwrap(), r["mtime"].as_f64())["ok"], true);
            assert_eq!(std::fs::read(&p).unwrap(), data.as_bytes(), "{data:?}");
        }
    }

    #[test]
    fn files_that_are_not_utf8_are_neither_opened_nor_replaced() {
        let utf16 = |text: &str, unit: fn(u16) -> [u8; 2]| text.encode_utf16().flat_map(unit).collect::<Vec<u8>>();
        let cases = [
            ("UTF-16 LE", utf16("\u{feff}hi \u{e9}\r\n", u16::to_le_bytes)),
            ("UTF-16 BE", utf16("\u{feff}hi \u{e9}\r\n", u16::to_be_bytes)),
            ("UTF-16 without a mark", utf16("hi\r\n", u16::to_le_bytes)),
            ("ANSI", b"caf\xe9 \x93quoted\x94\r\n".to_vec()),
            ("BOM then ANSI", b"\xef\xbb\xbfcaf\xe9".to_vec()),
        ];
        let t = TempDir::new();
        for (name, data) in cases {
            let p = t.file("a.md", &data);
            let r = read_file(s(&p));
            assert_eq!((&r["ok"], &r["refused"]), (&json!(false), &json!(true)), "{name}");
            assert!(r.get("text").is_none(), "{name}");
            for bom in [false, true] {
                assert_eq!(write_file(s(&p), "new", bom, None)["ok"], false, "{name}");
            }
            assert_eq!(std::fs::read(&p).unwrap(), data, "{name}");
        }
        assert_eq!(t.names(), ["a.md"]);
    }

    #[test]
    fn write_file_does_not_create_a_file_it_could_not_reopen() {
        let t = TempDir::new();
        let p = t.path().join("a.md");
        assert_eq!(write_file(s(&p), "a\0b", false, None)["ok"], false);
        assert!(!p.exists());
    }

    #[test]
    fn an_unreadable_recovery_file_is_an_error_to_the_page() {
        let t = TempDir::new();
        t.file("a1.md", [0xff, 0xfe, 0x00]);
        assert_eq!(read_recovery(t.path(), "a1")["ok"], false);
    }

    #[test]
    fn a_new_file_needs_an_existing_folder_and_a_usable_name() {
        let t = TempDir::new();
        let file = t.file("a.md", "x");
        let at = |name: &str| format!(r"{}\{name}", s(t.path()));
        for yes in ["new.md", "no extension", "caf\u{e9}.md", ".hidden"] {
            assert_eq!(new_file_error(&at(yes)), None, "{yes}");
        }
        for (name, why) in [
            (r"no\new.md", "does not exist"),
            (r"a.md\new.md", "is not a folder"),
            (r"folder\", "no such folder"),
            ("a.md:stream", "not a valid file name"),
            ("a?.md", "not a valid file name"),
            ("a*.md", "not a valid file name"),
            ("a|b.md", "not a valid file name"),
            ("a\nb.md", "not a valid file name"),
            ("NUL.md", "not a valid file name"),
            ("dot.", "not a valid file name"),
        ] {
            let error = new_file_error(&at(name)).unwrap_or_default();
            assert!(error.contains(why), "{name}: {error}");
        }
        assert!(new_file_error("new.md").is_some());
        assert!(new_file_error(r"C:\").is_some());
        assert_eq!(t.names(), ["a.md"]);
        assert_eq!(std::fs::read(file).unwrap(), b"x");
    }

    #[test]
    fn write_file_and_stat() {
        let t = TempDir::new();
        let p = t.path().join("a.md");
        let w = write_file(s(&p), "body", false, None);
        assert_eq!(w["ok"], true);
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "body");
        assert_eq!(stat(s(&p)), json!({ "mtime": w["mtime"], "exists": true, "isDir": false }));
        assert_eq!(stat(s(t.path()))["isDir"], true);
        assert_eq!(stat(s(&t.path().join("none"))), json!({ "mtime": 0.0, "exists": false, "isDir": false }));
        assert_eq!(write_file(s(&t.path().join("no").join("a.md")), "x", false, None)["ok"], false);
    }

    #[test]
    fn write_file_leaves_a_file_that_is_not_the_expected_one() {
        let t = TempDir::new();
        let p = t.file("a.md", "one");
        // As the page sends it back.
        let mtime: Value = serde_json::from_str(&read_file(s(&p))["mtime"].to_string()).unwrap();
        let mtime = mtime.as_f64().unwrap();
        for stale in [mtime - 1000.0, mtime + 1000.0, 0.0] {
            let w = write_file(s(&p), "two", false, Some(stale));
            assert_eq!((&w["ok"], &w["changed"]), (&json!(false), &json!(true)), "{stale}");
            assert_eq!(std::fs::read_to_string(&p).unwrap(), "one");
        }
        assert_eq!(write_file(s(&p), "two", false, Some(mtime))["ok"], true);
        std::fs::remove_file(&p).unwrap();
        assert_eq!(write_file(s(&p), "two", false, Some(mtime))["changed"], true);
        assert!(!p.exists(), "a deleted file was recreated unasked");
        assert_eq!(write_file(s(&p), "two", false, Some(0.0))["ok"], true);
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "two");
    }

    #[test]
    fn only_a_path_on_a_drive_that_answers_is_gone() {
        let t = TempDir::new();
        let file = t.file("a.md", "x");
        assert!(!is_gone(s(&file)) && !is_gone(s(t.path())));
        assert!(is_gone(s(&t.path().join("none.md"))));
        assert!(is_gone(s(&t.path().join(r"none\deeper.md"))));
        assert!(!is_gone("a.md") && !is_gone(""));
        // A drive letter that is not in use stands for one that is away.
        let away = ('D'..='Z').rev().find(|&d| drive_device(d).is_none()).unwrap();
        assert!(!is_gone(&format!(r"{away}:\notes\a.md")));
    }

    #[test]
    fn a_path_behind_a_link_whose_target_is_away_is_not_gone() {
        let t = TempDir::new();
        t.file(r"there\sub\a.md", "x");
        let link = t.path().join("link");
        junction(&link, &t.path().join("there"));
        junction(&t.path().join("outer"), t.path());
        let [behind, nested] = [r"link\sub\a.md", r"outer\link\sub\a.md"].map(|p| t.path().join(p));
        // While the target answers, what is not behind the link is gone as anywhere else.
        assert!(is_gone(s(&link.join("none.md"))));
        std::fs::rename(t.path().join("there"), t.path().join("away")).unwrap();
        for p in [&behind, &nested, &link] {
            assert!(!stat(s(p))["exists"].as_bool().unwrap(), "{p:?}");
            assert!(!is_gone(s(p)), "{p:?}");
        }
        // The link itself removed: there is nothing to come back.
        std::fs::remove_dir(&link).unwrap();
        assert!(is_gone(s(&behind)));
    }

    #[test]
    fn list_dir_sorts_and_filters() {
        let t = TempDir::new();
        for name in ["b.md", "A.txt", "pic.png", ".hidden.md", "Zed/x.md", "alpha/x.md", ".git/x.md", "node_modules/x.md", "target/x.md"] {
            t.file(name, "x");
        }
        assert_eq!(list_dir(s(t.path())), json!({ "dirs": ["alpha", "Zed"], "files": ["A.txt", "b.md"] }));
        assert_eq!(list_dir(s(&t.path().join("none"))), json!({ "dirs": [], "files": [] }));
    }

    #[test]
    fn list_articles_is_recursive_filtered_and_depth_limited() {
        let t = TempDir::new();
        t.file("top.md", "\u{feff}# Top");
        t.file("sub/deep.markdown", "deep");
        t.file("1/2/3/4/5/6/7/8/ok.md", "x");
        t.file("1/2/3/4/5/6/7/8/9/too-deep.md", "x");
        t.file("sub/notes.TXT", "x");
        for skipped in ["pic.png", ".hidden/a.md", "node_modules/a.md", "target/a.md"] {
            t.file(skipped, "x");
        }
        let (plain, list): (Vec<Value>, Vec<Value>) = list_articles(s(t.path())).into_iter().partition(|a| a["plain"] == true);
        assert_eq!(plain.len(), 1);
        assert!(plain[0]["path"].as_str().unwrap().ends_with("notes.TXT") && plain[0].get("head").is_none());
        let mut names: Vec<String> = list
            .iter()
            .map(|a| std::path::Path::new(a["path"].as_str().unwrap()).file_name().unwrap().to_string_lossy().to_string())
            .collect();
        names.sort();
        assert_eq!(names, ["deep.markdown", "ok.md", "top.md"]);
        let top = list.iter().find(|a| a["path"].as_str().unwrap().ends_with("top.md")).unwrap();
        assert_eq!(top["head"], "# Top");
        assert!(top["mtime"].as_f64().unwrap() > 0.0);
    }

    #[test]
    fn markdown_files_past_the_article_limit_are_still_named() {
        let t = TempDir::new();
        for i in 0..2_003 {
            t.file(&format!("{i}.md"), "x");
        }
        let (plain, articles): (Vec<Value>, Vec<Value>) = list_articles(s(t.path())).into_iter().partition(|a| a["plain"] == true);
        assert_eq!((articles.len(), plain.len()), (2_000, 3));
    }

    #[test]
    fn read_head_is_limited_and_drops_a_split_character() {
        let t = TempDir::new();
        // The 2048th byte is the first half of a two-byte character.
        let p = t.file("a.md", format!("{}é and more", "a".repeat(2047)));
        assert_eq!(read_head(&p), "a".repeat(2047));
        assert_eq!(read_head(&t.path().join("none.md")), "");
    }

    #[test]
    fn only_web_and_mail_links_open_externally() {
        for yes in ["http://example.com", "HTTPS://example.com/a?b=1", "mailto:a@example.com"] {
            assert!(is_external_url(yes), "{yes}");
        }
        for no in [
            "file:///C:/x.exe",
            "javascript:alert(1)",
            r"C:\Windows\System32\calc.exe",
            "https://example.com/a b",
            "https://example.com/\"x",
            "https://example.com/\r\n",
        ] {
            assert!(!is_external_url(no), "{no}");
        }
    }

    #[test]
    fn mermaid_renders_svg_or_reports_an_error() {
        assert!(render_mermaid("flowchart TD\n  A-->B", false, "flat").unwrap().svg.contains("<svg"));
        assert!(render_mermaid("this is not a diagram", true, "flat").is_err());
    }

    #[test]
    fn a_diagram_that_names_a_theme_gets_that_themes_background() {
        let card = |head: &str| {
            let src = format!("{head}\nflowchart TD\n  A-->B");
            let (light, dark) = (render_mermaid(&src, false, "flat").unwrap(), render_mermaid(&src, true, "flat").unwrap());
            assert_eq!(light.card, dark.card, "{head}");
            if light.card.is_some() {
                assert_eq!(light.svg, dark.svg, "{head}");
                // The app's diagram theme does not touch a diagram that names its own colors.
                for theme in ["hand", "default"] {
                    let d = render_mermaid(&src, true, theme).unwrap();
                    assert!(!d.sketch && d.card == light.card && d.svg == light.svg, "{head} {theme}");
                }
                assert!(!light.sketch, "{head}");
            }
            light.card
        };
        assert_eq!(card("---\nconfig:\n  theme: forest\n---").as_deref(), Some("white"));
        assert_eq!(card("%%{init: {'theme': 'dark'}}%%").as_deref(), Some("#333"));
        assert_eq!(card("%%{init: {'themeVariables': {'primaryColor': '#f00'}}}%%").as_deref(), Some("white"));
        let own = "%%{init: {'theme': 'base', 'themeVariables': {'background': '#000'}}}%%";
        assert_eq!(card(own).as_deref(), Some("#000"));
        for plain in ["", "%%{init: {'look': 'classic'}}%%", "%%{init: {'fontFamily': 'Arial'}}%%"] {
            assert_eq!(card(plain), None, "{plain}");
        }
    }

    #[test]
    fn a_diagram_is_flat_unless_it_or_the_app_asks_for_hand_drawn() {
        let flow = "flowchart TD\n  A-->B";
        let render = |head: &str, theme| render_mermaid(&format!("{head}\n{flow}"), false, theme).unwrap();
        assert!(!render("", "flat").sketch);
        assert!(render("", "hand").sketch);
        assert!(!render("%%{init: {'look': 'classic'}}%%", "hand").sketch);
        for head in ["%%{init: {'look': 'handDrawn'}}%%", "---\nconfig:\n  look: handDrawn\n---"] {
            for theme in ["flat", "hand", "default"] {
                let d = render(head, theme);
                assert!(d.sketch, "{head}");
                // merman's own hand-drawn strokes stay out; the UI draws them.
                assert_eq!(d.svg, render("", "hand").svg, "{head}");
            }
        }
    }

    #[test]
    fn flat_diagrams_are_black_and_white_in_both_modes() {
        let src = "flowchart TD\n  A-->B";
        for (dark, ink) in [(false, "#111111"), (true, "#e8e8e8")] {
            let svg = render_mermaid(src, dark, "flat").unwrap().svg;
            assert!(svg.contains(ink), "{ink}");
            assert!(!svg.to_ascii_lowercase().contains("#9370db"), "default theme purple");
        }
    }

    #[test]
    fn the_default_theme_is_mermaids_own_in_both_modes() {
        let default = |src: &str, dark| render_mermaid(src, dark, "default").unwrap();
        // Types that default to Mermaid's newer look, and one that does not.
        for src in ["flowchart TD\n  A-->B", "sequenceDiagram\n  A->>B: Hi", "classDiagram\n  A <|-- B", "pie\n  \"a\" : 1"] {
            let (light, dark) = (default(src, false), default(src, true));
            assert!(!light.sketch && light.card.as_deref() == Some("white"), "{src}");
            assert!(light.svg == dark.svg && light.card == dark.card, "{src}");
            let asked = render_mermaid(&format!("%%{{init: {{'theme': 'default', 'look': 'classic'}}}}%%\n{src}"), false, "flat");
            let svg = light.svg.to_ascii_lowercase();
            assert!(svg.contains("trebuchet ms"), "{src}");
            assert!(asked.unwrap().svg.to_ascii_lowercase().contains("#9370db") == svg.contains("#9370db"), "{src}");
        }
        let flow = default("flowchart TD\n  A-->B", false).svg.to_ascii_lowercase();
        assert!(flow.contains("#9370db") && flow.contains("#ececff"), "{flow}");
        // A diagram that asks for the flat look still gets it.
        let flat = default("%%{init: {'look': 'classic'}}%%\nflowchart TD\n  A-->B", false);
        assert!(flat.card.is_none() && flat.svg.contains("#111111"));
    }

    /// A diagram of each family merman draws, with markup wherever a label goes.
    fn labelled(family: &str) -> &'static str {
        match family {
            "flowchart" => "flowchart TD\n  subgraph s[\"§\"]\n  A[\"§\"]-->|\"§\"|B\n  end",
            "swimlane" => "swimlane-beta\n  subgraph s[\"§\"]\n  A[\"§\"]-->|\"§\"|B\n  end",
            "mindmap" => "mindmap\n  root[\"§\"]\n    a[\"§\"]",
            "architecture" => "architecture-beta\n  service a \"Seen §\" [Name]",
            "zenuml" => "zenuml\n  A->B: §",
            "sequence" => "sequenceDiagram\n  actor a as §\n  a->>a: §\n  Note over a: §",
            "c4" => "C4Context\n  Person(a, \"§\", \"§\")\n  System(b, \"§\")\n  Rel(a, b, \"§\")",
            "kanban" => "kanban\n  todo[\"§\"]\n    t1[\"§\"]@{ ticket: \"§\", assigned: \"§\" }",
            "class" => "classDiagram\n  class A[\"§\"]\n  note for A \"§\"",
            "er" => "erDiagram\n  A[\"§\"]\n  A ||--o{ B : \"§\"",
            "gantt" => "gantt\n  title §\n  section §\n  § :a1, 2024-01-01, 3d",
            "info" => "info",
            "pie" => "pie title §\n  \"§\" : 3",
            "requirement" => "requirementDiagram\n  element e {\n    type: \"§\"\n  }",
            "timeline" => "timeline\n  title §\n  2024 : §",
            "gitGraph" => "gitGraph\n  commit id: \"§\" tag: \"§\"",
            "state" => "stateDiagram-v2\n  state \"§\" as a\n  [*] --> a : §",
            "journey" => "journey\n  title §\n  section §\n    §: 5: §",
            "quadrantChart" => "quadrantChart\n  title §\n  \"§\": [0.3, 0.6]",
            "sankey" => "sankey-beta\n\"§\",b,10",
            "packet" => "packet-beta\n  0-15: \"§\"",
            "xychart" => "xychart-beta\n  title \"§\"\n  x-axis [\"§\", b]\n  bar [1, 2]",
            "block" => "block-beta\n  a[\"§\"] b\n  a -- \"§\" --> b",
            "eventmodeling" => "eventmodeling\ntf 01 ui CartUI\ntf 02 cmd AddItem [[D]]\ndata D {\n  a: \"§\"\n}",
            "treeView" => "treeView-beta\n  \"§\"\n    \"child\"",
            "radar" => "radar-beta\n  title §\n  axis a[\"§\"], b[\"B\"], c[\"C\"]\n  curve x[\"§\"]{1,2,3}",
            "ishikawa" => "ishikawa-beta\n  §\n    Cause",
            "treemap" => "treemap-beta\n\"§\"\n  \"§\": 3",
            "railroad" => "railroad-ebnf-beta\n  rule = \"§\" ;",
            "venn" => "venn-beta\n  set A[\"§\"]\n    text t1[\"§\"]\n  set B\n  union A,B",
            "wardley" => "wardley-beta\n  title §\n  component Tea [0.79, 0.61]",
            "cynefin" => "cynefin-beta\n  title §\n  complex\n    \"§\"",
            "usecase" => "usecase-beta\n  actor User\n  Login[\"§\"]\n  User -- \"§\" --> Login",
            "agentflow" => "agentflow-beta\n  A[\"§\"] --> B",
            _ => panic!("no sample for the new diagram family {family}"),
        }
    }

    #[test]
    fn every_diagram_type_draws_labels_as_svg_text_only() {
        let markup = "<img src=x> <b>Bold</b>";
        let heads = [
            "",
            "%%{init: {'htmlLabels': true}}%%\n",
            "%%{init: {'flowchart': {'htmlLabels': true}, 'class': {'htmlLabels': true}, 'kanban': {'htmlLabels': true}}}%%\n",
            "%%{init: {'theme': 'forest', 'themeVariables': {'htmlLabels': true}, 'securityLevel': 'loose'}}%%\n",
            "---\nconfig:\n  htmlLabels: true\n  look: handDrawn\n  flowchart:\n    htmlLabels: true\n  secure: []\n---\n",
        ];
        for family in merman::diagram_family_selectors() {
            let sample = labelled(family.logical_family_kind).replace('§', markup);
            for (head, theme) in heads.iter().flat_map(|h| [(h, "flat"), (h, "hand"), (h, "default")]) {
                let src = format!("{head}{sample}");
                let svg = match render_mermaid(&src, false, theme) {
                    Ok(d) => d.svg,
                    Err(e) => panic!("{src}\n{e}"),
                };
                for element in ["<foreignObject", "<img", "<div", "<span", "<p>", "<p ", "<b>", "<br"] {
                    assert!(!svg.contains(element), "{element}\n{src}\n{svg}");
                }
            }
        }
    }

    /// The rows of every `<text>` in `svg` that was made from an HTML label.
    fn labels(svg: &str) -> Vec<String> {
        svg.split("<text")
            .skip(1)
            .filter_map(|t| t.split_once("</text>"))
            .filter(|(t, _)| t.contains("data-width="))
            .map(|(t, _)| t.split("</tspan>").filter_map(|r| r.rsplit_once('>')).map(|r| r.1).collect::<Vec<_>>().join("|"))
            .collect()
    }

    #[test]
    fn replaced_labels_keep_their_text() {
        let render = |src: &str| labels(&render_mermaid(src, false, "flat").unwrap().svg);
        let kanban = "kanban\n  todo[To do]\n    t1[\"A long task title that must wrap onto more than one line\"]@{ ticket: \"T-1\", assigned: \"sam\" }\n    t2[\"<b>Bold</b> a<br>b &amp; c #60;d#62;\"]";
        assert_eq!(
            render(kanban),
            ["To do", "A long task title|that must wrap onto|more than one line", "T-1", "sam", "Bold a|b &amp; c &lt;d&gt;"]
        );
        let svg = render_mermaid(kanban, false, "flat").unwrap().svg;
        for (text, anchor) in [("To do", "middle"), ("A long task title", "start"), ("T-1", "start"), ("sam", "end")] {
            let before = &svg[..svg.find(&format!(">{text}</tspan>")).unwrap()];
            assert!(before.rsplit_once("<text").unwrap().1.contains(&format!("text-anchor=\"{anchor}\"")), "{text}");
        }
        assert_eq!(render("architecture-beta\n  service a \"Hi\" [Name]"), ["Hi"]);
        assert_eq!(render(labelled("venn").replace('§', "Some text").as_str()), ["Some text"]);
        assert_eq!(render("eventmodeling\ntf 01 ui CartUI"), ["CartUI"]);
        // Journey labels wrap, and merman's one-line copy of each is gone.
        let journey = render_mermaid("journey\n  section Morning\n    Read the overnight messages: 5: Me", false, "flat").unwrap().svg;
        assert_eq!(labels(&journey), ["Morning", "Read the overnight|messages"]);
        assert_eq!(journey.matches(">Morning<").count(), 1, "{journey}");
    }

    #[test]
    fn label_text_is_not_read_as_a_setting() {
        let text = "Set color: white; use max-width: 1px class=\"node-icon-text\"";
        let svg = svg_label(r#"<foreignObject width="400" height="24""#, &format!("<p>{text}</p>"), "middle", false, false);
        assert!(!svg.contains("style=") && !svg.contains("icon-text\" x="), "{svg}");
        assert!(svg.contains(r#"data-width="400""#) && svg.contains(&format!(">{text}</tspan>")), "{svg}");
        for src in [
            "kanban\n  todo[To do]\n    t1[\"Set color: white; then ship\"]",
            "venn-beta\n  set A\n    text t1[\"Use max-width: 1px here\"]\n  set B\n  union A,B",
        ] {
            let svg = render_mermaid(src, false, "flat").unwrap().svg;
            assert!(!svg.contains("fill:white") && !svg.contains(r#"data-width="1""#), "{svg}");
        }
    }

    #[test]
    fn only_a_plain_color_is_carried_over_to_a_label() {
        let label = |color: &str| {
            let html = format!(r#"<span style="color:{color}">a</span>"#);
            svg_label(r#"<foreignObject width="100" height="24""#, &html, "middle", false, false)
        };
        for color in ["red", "#a1B2c3", "rgb(1, 2, 3)", "hsl(240, 100%, 36.2%)", "blue !important"] {
            assert!(label(color).contains(r#" style="fill:"#), "{color}");
        }
        for color in ["url(a.png)", "URL(#a)", "red url(a)", "u\\72l(a)", "a/b", "&quot;a&quot;"] {
            assert!(!label(color).contains("style="), "{color}");
        }
    }
}
