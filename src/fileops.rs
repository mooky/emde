//! New, rename, delete and reveal for the sidebar. The page only names things: every path and name is
//! checked here, nothing is ever replaced, and a delete only ever moves to the Recycle Bin.
use crate::host::{drive_device, is_device_name, is_drive_path, is_md_like, link_target, real_path, SKIP_DIRS};
use std::io::ErrorKind;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use windows::core::{implement, Ref, HRESULT, HSTRING, PCWSTR};
use windows::Win32::Foundation::E_ABORT;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE};
use windows::Win32::UI::Shell::{
    FileOperation, IFileOperation, IFileOperationProgressSink, IFileOperationProgressSink_Impl, IShellItem,
    SHCreateItemFromParsingName, FILEOPERATION_FLAGS, FOFX_EARLYFAILURE, FOFX_RECYCLEONDELETE, FOF_ALLOWUNDO,
    FOF_NO_UI, TSF_DELETE_RECYCLE_IF_POSSIBLE,
};
use windows_sys::Win32::Storage::FileSystem::{GetDriveTypeW, GetVolumePathNameW, MoveFileW};

/// The shell cannot recycle a path this long (MAX_PATH, less the final NUL), and may delete it for good.
const MAX_SHELL_PATH: usize = 259;
const NO_BIN: &str = "it cannot be moved to the Recycle Bin here, so nothing was deleted";

/// The name the item gets: `name` if it is a plain name that stays in its folder and shows in the
/// sidebar. A file name without an extension the sidebar lists gets `ext`.
fn new_name(name: &str, ext: Option<&str>) -> Result<String, String> {
    if name.is_empty() {
        return Err("enter a name".into());
    }
    if name == "." || name == ".." || name.contains(|c: char| c.is_control() || "<>:\"/\\|?*".contains(c)) {
        return Err("a name cannot contain \\ / : * ? \" < > | or be . or ..".into());
    }
    if name.ends_with(['.', ' ']) || name.starts_with(' ') {
        return Err("a name cannot start with a space or end with a space or dot".into());
    }
    let name = match ext {
        Some(ext) if !is_md_like(name) => format!("{name}.{ext}"),
        _ => name.to_string(),
    };
    if is_device_name(&name) {
        return Err(format!("{name} is a name Windows reserves"));
    }
    if name.starts_with('.') || (ext.is_none() && SKIP_DIRS.iter().any(|d| d.eq_ignore_ascii_case(&name))) {
        return Err(format!("{name} would not be shown in the sidebar"));
    }
    if name.encode_utf16().count() > 255 {
        return Err("the name is too long".into());
    }
    Ok(name)
}

fn parts(path: &str) -> Vec<&str> {
    path.split(['\\', '/']).filter(|p| !p.is_empty()).collect()
}

/// Where `path`, the open folder `root` or something in it, is on disk, and whether it is the root.
/// No folder on the way down from the root may be a link or junction, so nothing leads out of it.
fn inside(root: &str, path: &str) -> Result<(PathBuf, bool), String> {
    let outside = || "it is not in the open folder".to_string();
    if !is_drive_path(root) || !is_drive_path(path) {
        return Err(outside());
    }
    let (base, names) = (parts(root), parts(path));
    if names.len() < base.len()
        || names.iter().any(|n| *n == "." || *n == "..")
        || !base.iter().zip(&names).all(|(a, b)| a.to_lowercase() == b.to_lowercase())
    {
        return Err(outside());
    }
    // As for loading images: only a path that has passed `real_path` is followed.
    let full = std::path::absolute(root).map_err(|e| e.to_string())?;
    let mut at = full
        .to_str()
        .and_then(|p| real_path(p, drive_device, link_target))
        .and_then(|p| std::fs::canonicalize(p).ok())
        .ok_or("the open folder cannot be reached")?;
    let rest = &names[base.len()..];
    for (i, name) in rest.iter().enumerate() {
        at.push(name);
        if i + 1 < rest.len() {
            let m = std::fs::symlink_metadata(&at).map_err(|e| e.to_string())?;
            if m.file_type().is_symlink() || !m.is_dir() {
                return Err("it is reached through a link or junction".into());
            }
        }
    }
    Ok((at, rest.is_empty()))
}

/// As `inside`, for something that is to be renamed or deleted: there, and neither the root nor a link.
fn item(root: &str, path: &str) -> Result<(PathBuf, std::fs::Metadata), String> {
    let (real, is_root) = inside(root, path)?;
    if is_root {
        return Err("the open folder itself cannot be changed here".into());
    }
    match std::fs::symlink_metadata(&real) {
        Err(e) if e.kind() == ErrorKind::NotFound => Err("it is no longer there".into()),
        Err(e) => Err(e.to_string()),
        Ok(m) if m.file_type().is_symlink() => Err("it is a link or junction; change it in Explorer".into()),
        Ok(m) => Ok((real, m)),
    }
}

/// `name` in the folder `dir`, spelled as the page spells paths.
fn join(dir: &str, name: &str) -> String {
    format!("{}\\{name}", dir.trim_end_matches(['\\', '/']))
}

fn taken(path: &Path, name: &str, e: std::io::Error) -> String {
    if std::fs::symlink_metadata(path).is_ok() {
        format!("{name} already exists")
    } else {
        e.to_string()
    }
}

/// Makes an empty file, or a folder, in `dir` and returns its path.
pub fn create(root: &str, dir: &str, name: &str, folder: bool) -> Result<String, String> {
    let (real, _) = inside(root, dir)?;
    // The last part may be a link, which `inside` has not looked at.
    if !std::fs::symlink_metadata(&real).is_ok_and(|m| m.is_dir() && !m.file_type().is_symlink()) {
        return Err("that folder is not there".into());
    }
    let name = new_name(name, (!folder).then_some("md"))?;
    let path = real.join(&name);
    let made = if folder {
        std::fs::create_dir(&path)
    } else {
        std::fs::OpenOptions::new().write(true).create_new(true).open(&path).map(drop)
    };
    made.map_err(|e| taken(&path, &name, e))?;
    Ok(join(dir, &name))
}

fn wide(p: &Path) -> Vec<u16> {
    p.as_os_str().encode_wide().chain([0]).collect()
}

/// Renames a file or folder within its own folder and returns the new path.
pub fn rename(root: &str, path: &str, name: &str) -> Result<String, String> {
    let (real, meta) = item(root, path)?;
    let old_ext = real.extension().and_then(|e| e.to_str()).filter(|_| meta.is_file());
    let name = new_name(name, meta.is_file().then(|| old_ext.unwrap_or("md")))?;
    let to = real.with_file_name(&name);
    // Unlike `std::fs::rename`, this fails if something else has the name. A change of case is allowed.
    if unsafe { MoveFileW(wide(&real).as_ptr(), wide(&to).as_ptr()) } == 0 {
        let e = std::io::Error::last_os_error();
        return Err(taken(&to, &name, e));
    }
    let dir = path.trim_end_matches(['\\', '/']).rsplit_once(['\\', '/']).map_or("", |(d, _)| d);
    Ok(join(dir, &name))
}

/// Network, removable and other drives have no Recycle Bin, and a shell delete there is permanent.
fn has_fixed_drive(path: &str) -> bool {
    const DRIVE_FIXED: u32 = 3;
    let mut volume = [0u16; 512];
    let name = wide(Path::new(path));
    unsafe {
        GetVolumePathNameW(name.as_ptr(), volume.as_mut_ptr(), volume.len() as u32) != 0
            && GetDriveTypeW(volume.as_ptr()) == DRIVE_FIXED
    }
}

/// Fails if anything in the folder `dir` has a path the shell cannot handle. Links are not followed.
fn check_lengths(dir: &Path) -> Result<(), String> {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for e in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
            let e = e.map_err(|e| e.to_string())?;
            let path = e.path();
            if crate::plain_path(&path.to_string_lossy()).encode_utf16().count() > MAX_SHELL_PATH {
                return Err(format!("it holds a path too long for the Recycle Bin, so {NO_BIN}"));
            }
            if e.file_type().map_err(|e| e.to_string())?.is_dir() {
                stack.push(path);
            }
        }
    }
    Ok(())
}

/// Stops the delete of anything the shell is not going to put in the Recycle Bin: a bin that is off or
/// too small for the item would otherwise mean a permanent delete.
#[implement(IFileOperationProgressSink)]
struct RecycleOnly(Arc<AtomicBool>);

#[allow(non_snake_case)]
impl IFileOperationProgressSink_Impl for RecycleOnly_Impl {
    fn PreDeleteItem(&self, dwflags: u32, _: Ref<IShellItem>) -> windows::core::Result<()> {
        if dwflags & TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32 == 0 {
            self.0.store(true, Ordering::SeqCst);
            return Err(E_ABORT.into());
        }
        Ok(())
    }
    fn StartOperations(&self) -> windows::core::Result<()> {
        Ok(())
    }
    fn FinishOperations(&self, _: HRESULT) -> windows::core::Result<()> {
        Ok(())
    }
    fn PreRenameItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }
    fn PostRenameItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR, _: HRESULT, _: Ref<IShellItem>) -> windows::core::Result<()> {
        Ok(())
    }
    fn PreMoveItem(&self, _: u32, _: Ref<IShellItem>, _: Ref<IShellItem>, _: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }
    fn PostMoveItem(&self, _: u32, _: Ref<IShellItem>, _: Ref<IShellItem>, _: &PCWSTR, _: HRESULT, _: Ref<IShellItem>) -> windows::core::Result<()> {
        Ok(())
    }
    fn PreCopyItem(&self, _: u32, _: Ref<IShellItem>, _: Ref<IShellItem>, _: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }
    fn PostCopyItem(&self, _: u32, _: Ref<IShellItem>, _: Ref<IShellItem>, _: &PCWSTR, _: HRESULT, _: Ref<IShellItem>) -> windows::core::Result<()> {
        Ok(())
    }
    fn PostDeleteItem(&self, _: u32, _: Ref<IShellItem>, _: HRESULT, _: Ref<IShellItem>) -> windows::core::Result<()> {
        Ok(())
    }
    fn PreNewItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }
    fn PostNewItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR, _: &PCWSTR, _: u32, _: HRESULT, _: Ref<IShellItem>) -> windows::core::Result<()> {
        Ok(())
    }
    fn UpdateProgress(&self, _: u32, _: u32) -> windows::core::Result<()> {
        Ok(())
    }
    fn ResetTimer(&self) -> windows::core::Result<()> {
        Ok(())
    }
    fn PauseTimer(&self) -> windows::core::Result<()> {
        Ok(())
    }
    fn ResumeTimer(&self) -> windows::core::Result<()> {
        Ok(())
    }
}

/// Runs `f` with COM set up on this thread.
fn with_com<T>(f: impl FnOnce() -> T) -> T {
    let init = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
    let result = f();
    if init.is_ok() {
        unsafe { CoUninitialize() };
    }
    result
}

const RECYCLE: FILEOPERATION_FLAGS =
    FILEOPERATION_FLAGS(FOF_NO_UI.0 | FOF_ALLOWUNDO.0 | FOFX_RECYCLEONDELETE.0 | FOFX_EARLYFAILURE.0);

/// The shell's delete of `path`, abandoned unless the item is bound for the Recycle Bin.
fn shell_delete(path: &str, flags: FILEOPERATION_FLAGS) -> Result<(), String> {
    let refused = Arc::new(AtomicBool::new(false));
    let run = || -> windows::core::Result<()> {
        unsafe {
            let op: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL)?;
            op.SetOperationFlags(flags)?;
            let item: IShellItem = SHCreateItemFromParsingName(&HSTRING::from(path), None)?;
            let sink: IFileOperationProgressSink = RecycleOnly(refused.clone()).into();
            op.DeleteItem(&item, &sink)?;
            op.PerformOperations()
        }
    };
    let result = with_com(run);
    if refused.load(Ordering::SeqCst) {
        return Err(NO_BIN.into());
    }
    result.map_err(|e| e.message())?;
    match std::fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        _ => Err("Windows did not delete it; another program may be using it".into()),
    }
}

/// Moves a file or folder in the open folder to the Recycle Bin, or does nothing and says why.
pub fn delete(root: &str, path: &str) -> Result<(), String> {
    let (real, meta) = item(root, path)?;
    let plain = crate::plain_path(&real.to_string_lossy());
    if !has_fixed_drive(&plain) {
        return Err(format!("this drive has no Recycle Bin, so {NO_BIN}"));
    }
    if plain.encode_utf16().count() > MAX_SHELL_PATH {
        return Err(format!("the path is too long for the Recycle Bin, so {NO_BIN}"));
    }
    // The shell drops a final dot or space, and would then delete a different file.
    if plain.split('\\').any(|p| p.ends_with(['.', ' '])) {
        return Err(format!("Windows cannot handle a name ending in a dot or space, so {NO_BIN}"));
    }
    if meta.is_dir() {
        check_lengths(&real)?;
    }
    shell_delete(&plain, RECYCLE)
}

/// Opens Explorer with the item selected. The path is handed to the shell as data, never a command line.
pub fn reveal(root: &str, path: &str) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::{ILCreateFromPathW, ILFree, SHOpenFolderAndSelectItems};
    let (real, _) = inside(root, path)?;
    std::fs::symlink_metadata(&real).map_err(|_| "it is no longer there")?;
    let name = wide(Path::new(&crate::plain_path(&real.to_string_lossy())));
    with_com(|| unsafe {
        let id = ILCreateFromPathW(name.as_ptr());
        if id.is_null() {
            return Err("Explorer cannot show this path".to_string());
        }
        let hr = SHOpenFolderAndSelectItems(id, 0, std::ptr::null(), 0);
        ILFree(id);
        if hr < 0 {
            return Err("Explorer could not be opened".into());
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::TempDir;

    fn s(p: &Path) -> &str {
        p.to_str().unwrap()
    }

    fn junction(link: &Path, target: &Path) {
        let out = std::process::Command::new("cmd").args(["/C", "mklink", "/J", s(link), s(target)]).output().unwrap();
        assert!(out.status.success(), "{out:?}");
    }

    #[test]
    fn names_cannot_leave_the_folder_or_be_reserved() {
        for name in ["", ".", "..", "a\\b", "a/b", "..\\x", "C:x", "a.md:stream", "a*", "a?", "a\"", "<a>", "a|b", "a\0", "a\n", "a.", "a ", " a",
            "CON", "nul.md", "com1.txt", "LPT¹", ".hidden"] {
            assert!(new_name(name, Some("md")).is_err(), "{name:?}");
            assert!(new_name(name, None).is_err(), "{name:?} as a folder");
        }
        assert!(new_name("node_modules", None).is_err());
        assert!(new_name(&"x".repeat(256), None).is_err());
        assert_eq!(new_name("notes", Some("md")).unwrap(), "notes.md");
        assert_eq!(new_name("v1.2", Some("txt")).unwrap(), "v1.2.txt");
        assert_eq!(new_name("a.markdown", Some("md")).unwrap(), "a.markdown");
        assert_eq!(new_name("drafts 2", None).unwrap(), "drafts 2");
    }

    #[test]
    fn new_items_never_replace_anything() {
        let t = TempDir::new();
        let root = s(t.path());
        t.file("kept.md", "kept");
        t.file("sub/x.md", "x");
        assert_eq!(create(root, root, "a", false).unwrap(), format!(r"{root}\a.md"));
        assert_eq!(create(root, &format!(r"{root}\sub"), "in", true).unwrap(), format!(r"{root}\sub\in"));
        for (name, folder) in [("kept", false), ("KEPT.MD", false), ("sub", false), ("sub", true), ("kept.md", true)] {
            let r = create(root, root, name, folder);
            // `sub` as a file is `sub.md`, which is free.
            if name == "sub" && !folder {
                assert!(r.is_ok());
            } else {
                assert!(r.unwrap_err().ends_with("already exists"), "{name} {folder}");
            }
        }
        assert_eq!(std::fs::read(t.path().join("kept.md")).unwrap(), b"kept");
        assert!(create(root, &format!(r"{root}\missing"), "a", false).is_err());
        assert!(create(root, &format!(r"{root}\kept.md"), "a", false).is_err());
    }

    #[test]
    fn rename_keeps_others_and_allows_a_change_of_case() {
        let t = TempDir::new();
        let root = s(t.path());
        t.file("a.md", "a");
        t.file("b.md", "b");
        t.file("dir/n.txt", "n");
        let at = |n: &str| format!(r"{root}\{n}");
        assert!(rename(root, &at("a.md"), "b").unwrap_err().ends_with("already exists"));
        assert!(rename(root, &at("a.md"), "dir.md").is_ok());
        assert!(rename(root, &at("dir.md"), "a.md").is_ok());
        assert!(rename(root, &at("dir"), "b.md").unwrap_err().ends_with("already exists"));
        assert_eq!(std::fs::read(t.path().join("b.md")).unwrap(), b"b");
        assert_eq!(rename(root, &at("a.md"), "A").unwrap(), at("A.md"));
        assert_eq!(rename(root, &at("dir"), "Dir").unwrap(), at("Dir"));
        assert_eq!(t.names(), ["A.md", "Dir", "b.md"]);
        // A file keeps its own extension.
        assert_eq!(rename(root, &at(r"Dir\n.txt"), "m").unwrap(), at(r"Dir\m.txt"));
        assert_eq!(rename(root, &at("A.md"), "A.md").unwrap(), at("A.md"));
        assert!(rename(root, &at("gone.md"), "z").is_err());
        assert!(rename(root, root, "z").is_err());
    }

    #[test]
    fn nothing_outside_the_open_folder_is_touched() {
        let t = TempDir::new();
        t.file("open/in.md", "in");
        let secret = t.file("outside/secret.md", "secret");
        let open = t.path().join("open");
        let root = s(&open);
        junction(&open.join("out"), &t.path().join("outside"));
        let paths = [
            s(&secret).to_string(),
            format!(r"{root}\..\outside\secret.md"),
            format!(r"{root}\out\secret.md"),
            format!(r"{root}2\a.md"),
            r"\\server\share\a.md".into(),
            r"\\?\C:\a.md".into(),
            "a.md".into(),
        ];
        for p in &paths {
            assert!(rename(root, p, "z").is_err(), "{p}");
            assert!(delete(root, p).is_err(), "{p}");
            assert!(reveal(root, p).is_err(), "{p}");
            assert!(create(root, p, "z", false).is_err(), "{p}");
        }
        // The junction itself is left alone too, and nothing is made through it.
        let out = format!(r"{root}\out");
        assert!(rename(root, &out, "z").is_err());
        assert!(delete(root, &out).is_err());
        assert!(create(root, &out, "z", false).is_err());
        assert!(delete(root, root).is_err());
        assert!(delete("", s(&secret)).is_err());
        assert!(rename(root, &format!(r"{root}\in.md"), r"..\outside\z").is_err());
        assert_eq!(std::fs::read(&secret).unwrap(), b"secret");
        assert_eq!(std::fs::read_dir(t.path().join("outside")).unwrap().count(), 1);
        std::fs::remove_dir(open.join("out")).unwrap();
    }

    /// Without the flags that ask for the Recycle Bin the shell means to delete for good, which is
    /// what the sink has to stop.
    #[test]
    fn an_item_not_bound_for_the_recycle_bin_is_not_deleted() {
        let t = TempDir::new();
        let file = t.file("keep.md", "keep");
        let inner = t.file("folder/keep.md", "keep");
        for p in [file.clone(), t.path().join("folder")] {
            assert_eq!(shell_delete(s(&p), FOF_NO_UI), Err(NO_BIN.to_string()), "{p:?}");
        }
        assert_eq!(std::fs::read(file).unwrap(), b"keep");
        assert_eq!(std::fs::read(inner).unwrap(), b"keep");
    }

    #[test]
    fn a_folder_with_a_path_too_long_for_the_bin_is_left_alone() {
        let t = TempDir::new();
        let root = s(t.path());
        let mut deep = std::fs::canonicalize(t.path()).unwrap().join("long");
        for _ in 0..4 {
            deep.push("d".repeat(80));
        }
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join("a.md"), "a").unwrap();
        assert!(delete(root, &format!(r"{root}\long")).unwrap_err().contains("too long"));
        assert!(deep.join("a.md").exists());
        std::fs::remove_dir_all(t.path().join("long")).unwrap();
    }

    /// This one really uses the Recycle Bin: it leaves one small file and one folder in it.
    #[test]
    fn delete_moves_to_the_recycle_bin() {
        let t = TempDir::new();
        let root = s(t.path());
        t.file("emde-test-recycled-file.md", "recycled by an emde test");
        t.file("emde-test-recycled-folder/note.md", "recycled by an emde test");
        delete(root, &format!(r"{root}\emde-test-recycled-file.md")).unwrap();
        delete(root, &format!(r"{root}\emde-test-recycled-folder")).unwrap();
        assert!(t.names().is_empty());
    }
}
