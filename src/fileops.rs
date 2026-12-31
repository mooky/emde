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
use windows_sys::Win32::Storage::FileSystem::{
    GetDiskFreeSpaceExW, GetDriveTypeW, GetVolumeNameForVolumeMountPointW, GetVolumePathNameW, MoveFileW,
};
use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD};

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

/// The folder the volume holding `path` is mounted at, NUL terminated. None unless it is a fixed
/// drive: network, removable and other drives have no Recycle Bin, and a shell delete there is permanent.
fn fixed_volume(path: &str) -> Option<[u16; 512]> {
    const DRIVE_FIXED: u32 = 3;
    let mut volume = [0u16; 512];
    let name = wide(Path::new(path));
    let fixed = unsafe {
        GetVolumePathNameW(name.as_ptr(), volume.as_mut_ptr(), volume.len() as u32) != 0
            && GetDriveTypeW(volume.as_ptr()) == DRIVE_FIXED
    };
    fixed.then_some(volume)
}

const BIN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume";
const POLICY_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Policies\Explorer";

/// A number in the registry: `Ok(None)` if it is not set, an error if it is there but cannot be read.
fn registry_number(hive: HKEY, key: &str, value: &str) -> Result<Option<u32>, ()> {
    let (key, value) = (wide(Path::new(key)), wide(Path::new(value)));
    let (mut data, mut size) = (0u32, 4u32);
    let data_ptr = (&mut data as *mut u32).cast();
    let status = unsafe {
        RegGetValueW(hive, key.as_ptr(), value.as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), data_ptr, &mut size)
    };
    match status {
        0 => Ok(Some(data)),
        2 => Ok(None), // ERROR_FILE_NOT_FOUND
        _ => Err(()),
    }
}

/// The capacity of the Recycle Bin of the volume `id` (`{guid}`), which holds `disk` bytes, going by its
/// settings and the group policies. An error if the bin is off, if Windows has no settings for it yet, or
/// if that cannot be told. The settings are only read, through `read`.
fn bin_limit(id: &str, disk: u64, read: impl Fn(HKEY, &str, &str) -> Result<Option<u32>, ()>) -> Result<u64, String> {
    let unknown = || format!("the Recycle Bin settings for this drive cannot be read, so nothing was deleted");
    let off = || format!("the Recycle Bin is turned off, so nothing was deleted");
    let unset = || {
        "Windows has no Recycle Bin settings for this drive yet, so nothing was deleted; \
         delete a file on this drive in Explorer once, then try again"
            .to_string()
    };
    let get = |hive, key: &str, value| read(hive, key, value).map_err(|()| unknown());
    let mut limit = u64::MAX;
    for hive in [HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE] {
        if get(hive, POLICY_KEY, "NoRecycleFiles")?.is_some_and(|v| v != 0) {
            return Err(off());
        }
        // The policy's size is a percentage of the drive.
        if let Some(percent) = get(hive, POLICY_KEY, "RecycleBinSize")? {
            limit = limit.min(disk / 100 * u64::from(percent.min(100)));
        }
    }
    let key = format!(r"{BIN_KEY}\{id}");
    let set = |value| get(HKEY_CURRENT_USER, &key, value)?.ok_or_else(unset);
    if set("NukeOnDelete")? != 0 {
        return Err(off());
    }
    Ok(limit.min(u64::from(set("MaxCapacity")?) << 20)) // in MB
}

/// `bin_limit` for the volume holding `path`.
fn volume_bin_limit(path: &str) -> Result<u64, String> {
    let volume = fixed_volume(path).ok_or_else(|| format!("this drive has no Recycle Bin, so nothing was deleted"))?;
    let unknown = || format!("the Recycle Bin settings for this drive cannot be read, so nothing was deleted");
    let mut name = [0u16; 64];
    let mut disk = 0u64;
    let found = unsafe {
        GetVolumeNameForVolumeMountPointW(volume.as_ptr(), name.as_mut_ptr(), name.len() as u32) != 0
            && GetDiskFreeSpaceExW(volume.as_ptr(), std::ptr::null_mut(), &mut disk, std::ptr::null_mut()) != 0
    };
    if !found {
        return Err(unknown());
    }
    // `\\?\Volume{guid}\`
    let name = String::from_utf16_lossy(&name);
    let id = name.find('{').zip(name.find('}')).map(|(a, b)| &name[a..=b]).ok_or_else(unknown)?;
    bin_limit(id, disk, registry_number)
}

/// What a file of `len` bytes counts for: whole clusters.
fn on_disk(len: u64) -> u64 {
    len.div_ceil(4096).saturating_mul(4096)
}

/// The size of everything in the folder `dir`. Fails if anything there has a path the shell cannot
/// handle. Links are not followed.
fn folder_size(dir: &Path) -> Result<u64, String> {
    let mut total = 0u64;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for e in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
            let e = e.map_err(|e| e.to_string())?;
            let path = e.path();
            if crate::plain_path(&path.to_string_lossy()).encode_utf16().count() > MAX_SHELL_PATH {
                return Err(format!("it holds a path too long for the Recycle Bin, so nothing was deleted"));
            }
            let kind = e.file_type().map_err(|e| e.to_string())?;
            if kind.is_dir() {
                stack.push(path);
            } else if kind.is_file() {
                total = total.saturating_add(on_disk(e.metadata().map_err(|e| e.to_string())?.len()));
            }
        }
    }
    Ok(total)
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
    delete_within(root, path, volume_bin_limit)
}

/// `delete`, with `limit` telling how large an item the Recycle Bin of its drive takes.
fn delete_within(root: &str, path: &str, limit: impl Fn(&str) -> Result<u64, String>) -> Result<(), String> {
    let (real, meta) = item(root, path)?;
    let plain = crate::plain_path(&real.to_string_lossy());
    let limit = limit(&plain)?;
    if plain.encode_utf16().count() > MAX_SHELL_PATH {
        return Err(format!("the path is too long for the Recycle Bin, so nothing was deleted"));
    }
    // The shell drops a final dot or space, and would then delete a different file.
    if plain.split('\\').any(|p| p.ends_with(['.', ' '])) {
        return Err(format!("Windows cannot handle a name ending in a dot or space, so nothing was deleted"));
    }
    let size = if meta.is_dir() { folder_size(&real)? } else { on_disk(meta.len()) };
    // The sink does not catch this: for a single file too large for the bin, the shell still says it
    // will recycle it, and then deletes it for good. The margin is for anything Windows counts
    // towards the capacity that the size here does not.
    if size >= limit - limit / 20 {
        return Err(format!("it is too large for the Recycle Bin, so nothing was deleted"));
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

    #[test]
    fn an_item_that_does_not_fit_in_the_bin_is_left_alone() {
        let t = TempDir::new();
        let root = s(t.path());
        let file = t.file("big.md", [b'x'; 5000]);
        t.file("folder/a.md", "a");
        t.file("folder/sub/b.md", "b");
        // The file takes two clusters, and so do the folder's two small files.
        for name in ["big.md", "folder"] {
            let r = delete_within(root, &format!(r"{root}\{name}"), |_| Ok(8192));
            assert!(r.unwrap_err().contains("too large"), "{name}");
            // Under the capacity, but not by the margin.
            let r = delete_within(root, &format!(r"{root}\{name}"), |_| Ok(8500));
            assert!(r.unwrap_err().contains("too large"), "{name}");
            let r = delete_within(root, &format!(r"{root}\{name}"), |_| Err("unreadable".into()));
            assert_eq!(r, Err("unreadable".to_string()), "{name}");
        }
        assert_eq!(std::fs::read(file).unwrap().len(), 5000);
        assert_eq!(folder_size(&t.path().join("folder")).unwrap(), 8192);
    }

    #[test]
    fn the_bin_limit_follows_its_settings_and_the_policies() {
        const MB: u64 = 1 << 20;
        type Values = &'static [(HKEY, &'static str, Result<u32, ()>)];
        let limit = |values: Values| {
            bin_limit("{id}", 1000 * MB, |hive, key, value| {
                let volume = ["NukeOnDelete", "MaxCapacity"].contains(&value);
                assert_eq!(key, if volume { format!(r"{BIN_KEY}\{{id}}") } else { POLICY_KEY.to_string() });
                values.iter().find(|v| v.0 == hive && v.1 == value).map(|v| v.2).transpose()
            })
        };
        const USER: HKEY = HKEY_CURRENT_USER;
        const MACHINE: HKEY = HKEY_LOCAL_MACHINE;
        const ON: (HKEY, &str, Result<u32, ()>) = (USER, "NukeOnDelete", Ok(0));
        const MAX: (HKEY, &str, Result<u32, ()>) = (USER, "MaxCapacity", Ok(500));
        assert_eq!(limit(&[ON, MAX]), Ok(500 * MB));
        assert_eq!(limit(&[ON, MAX, (MACHINE, "RecycleBinSize", Ok(10))]), Ok(100 * MB));
        assert_eq!(limit(&[ON, MAX, (USER, "RecycleBinSize", Ok(90))]), Ok(500 * MB));
        assert_eq!(limit(&[ON, MAX, (USER, "NoRecycleFiles", Ok(0))]), Ok(500 * MB));
        for (values, why) in [
            (&[(USER, "NukeOnDelete", Ok(1)), MAX] as Values, "turned off"),
            (&[ON, MAX, (USER, "NoRecycleFiles", Ok(1))], "turned off"),
            (&[ON, MAX, (MACHINE, "NoRecycleFiles", Ok(1))], "turned off"),
            (&[], "no Recycle Bin settings"),
            (&[ON], "no Recycle Bin settings"),
            (&[MAX], "no Recycle Bin settings"),
            (&[(MACHINE, "NoRecycleFiles", Ok(1))], "turned off"),
            (&[(USER, "NukeOnDelete", Err(())), MAX], "cannot be read"),
            (&[ON, (USER, "MaxCapacity", Err(()))], "cannot be read"),
            (&[ON, MAX, (MACHINE, "RecycleBinSize", Err(()))], "cannot be read"),
        ] {
            assert!(limit(values).unwrap_err().contains(why), "{values:?}");
        }
    }

    /// This one really uses the Recycle Bin: it leaves one small file and one folder in it.
    #[test]
    fn delete_moves_to_the_recycle_bin() {
        let t = TempDir::new();
        let root = s(t.path());
        t.file("emde-test-recycled-file.md", "recycled by an emde test");
        t.file("emde-test-recycled-folder/note.md", "recycled by an emde test");
        // Not this machine's settings: a fresh one may have none yet.
        for name in ["emde-test-recycled-file.md", "emde-test-recycled-folder"] {
            // Each takes one cluster, which fits with the margin to spare.
            delete_within(root, &format!(r"{root}\{name}"), |_| Ok(8192)).unwrap();
        }
        assert!(t.names().is_empty());
    }
}
