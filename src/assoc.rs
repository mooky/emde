//! Per-user (HKCU) file association for Markdown files; no admin rights needed.
//!
//! The extension keys are shared with other apps, so emde only ever changes their default value, and
//! keeps what was there under its own ProgID to put back on `--unregister`.

use std::io;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteKeyW, RegDeleteTreeW, RegDeleteValueW, RegOpenKeyExW,
    RegQueryInfoKeyW, RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ,
};

/// Where the real associations live. Tests pass a key of their own instead.
const CLASSES: &str = r"Software\Classes";
const PROG_ID: &str = "emde.markdown";
const EXTENSIONS: [&str; 3] = [".md", ".markdown", ".mdown"];
/// The default value of a key has the empty name.
const DEFAULT: &str = "";

pub fn register_file_association(add: bool) -> i32 {
    let result = if add {
        std::env::current_exe().and_then(|exe| register(CLASSES, &exe.to_string_lossy()))
    } else {
        unregister(CLASSES)
    };
    i32::from(result.is_err())
}

fn register(classes: &str, exe: &str) -> io::Result<()> {
    let prog = format!(r"{classes}\{PROG_ID}");
    let set = |sub: &str, data: &str| Key::create(&format!("{prog}{sub}"))?.set(DEFAULT, &Value::string(data));
    set("", "Markdown Document")?;
    set(r"\shell\open\command", &format!("\"{exe}\" \"%1\""))?;
    set(r"\DefaultIcon", &format!("\"{exe}\",0"))?;

    let previous = Key::create(&previous_key(classes))?;
    for ext in EXTENSIONS {
        let key = Key::create(&format!(r"{classes}\{ext}"))?;
        match key.get(DEFAULT)? {
            // Registered already: what was saved the first time still stands.
            Some(v) if v.is_prog_id() => continue,
            // Saved before it is overwritten, so a failure here leaves the old default in place.
            Some(v) => previous.set(ext, &v)?,
            None => previous.delete_value(ext)?,
        }
        key.set(DEFAULT, &Value::string(PROG_ID))?;
    }
    Ok(())
}

fn unregister(classes: &str) -> io::Result<()> {
    let previous = Key::open(&previous_key(classes))?;
    for ext in EXTENSIONS {
        let path = format!(r"{classes}\{ext}");
        let Some(key) = Key::open(&path)? else { continue };
        // Another app has taken the extension over since, so it is not ours to change.
        if !key.get(DEFAULT)?.is_some_and(|v| v.is_prog_id()) {
            continue;
        }
        let saved = match &previous {
            Some(p) => p.get(ext)?,
            None => None,
        };
        match saved {
            Some(v) => key.set(DEFAULT, &v)?,
            // Nothing was there before, or an older emde registered without saving it.
            None => {
                key.delete_value(DEFAULT)?;
                if key.is_empty()? {
                    drop(key);
                    delete_empty_key(&path)?;
                }
            }
        }
    }
    drop(previous);
    // Last, so that the saved defaults survive a failure above and unregistering can be retried.
    delete_tree(&format!(r"{classes}\{PROG_ID}"))
}

fn previous_key(classes: &str) -> String {
    format!(r"{classes}\{PROG_ID}\PreviousDefaults")
}

/// A registry value as stored, so that it goes back with the same type and bytes.
#[derive(Clone, Debug, PartialEq)]
struct Value {
    kind: u32,
    data: Vec<u8>,
}

impl Value {
    fn string(s: &str) -> Value {
        Value { kind: REG_SZ, data: s.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect() }
    }

    fn is_prog_id(&self) -> bool {
        let units: Vec<u16> = self.data.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        let text = String::from_utf16_lossy(&units);
        text.trim_end_matches('\0').eq_ignore_ascii_case(PROG_ID)
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

fn check(status: u32) -> io::Result<()> {
    match status {
        ERROR_SUCCESS => Ok(()),
        e => Err(io::Error::from_raw_os_error(e as i32)),
    }
}

/// `check`, counting something that is already gone as success.
fn check_gone(status: u32) -> io::Result<()> {
    if status == ERROR_FILE_NOT_FOUND { Ok(()) } else { check(status) }
}

/// An open key below HKCU.
struct Key(HKEY);

impl Key {
    fn create(path: &str) -> io::Result<Key> {
        let mut key = null_mut();
        check(unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                wide(path).as_ptr(),
                0,
                null(),
                REG_OPTION_NON_VOLATILE,
                KEY_READ | KEY_WRITE,
                null(),
                &mut key,
                null_mut(),
            )
        })?;
        Ok(Key(key))
    }

    /// `None` if there is no such key.
    fn open(path: &str) -> io::Result<Option<Key>> {
        let mut key = null_mut();
        match unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, wide(path).as_ptr(), 0, KEY_READ | KEY_WRITE, &mut key) } {
            ERROR_FILE_NOT_FOUND => Ok(None),
            status => check(status).map(|()| Some(Key(key))),
        }
    }

    /// `None` if there is no such value.
    fn get(&self, name: &str) -> io::Result<Option<Value>> {
        let name = wide(name);
        let (mut kind, mut len) = (0, 0);
        match unsafe { RegQueryValueExW(self.0, name.as_ptr(), null(), &mut kind, null_mut(), &mut len) } {
            ERROR_FILE_NOT_FOUND => return Ok(None),
            status => check(status)?,
        }
        let mut data = vec![0u8; len as usize];
        check(unsafe { RegQueryValueExW(self.0, name.as_ptr(), null(), &mut kind, data.as_mut_ptr(), &mut len) })?;
        data.truncate(len as usize);
        Ok(Some(Value { kind, data }))
    }

    fn set(&self, name: &str, value: &Value) -> io::Result<()> {
        let len = value.data.len() as u32;
        check(unsafe { RegSetValueExW(self.0, wide(name).as_ptr(), 0, value.kind, value.data.as_ptr(), len) })
    }

    fn delete_value(&self, name: &str) -> io::Result<()> {
        check_gone(unsafe { RegDeleteValueW(self.0, wide(name).as_ptr()) })
    }

    /// No values and no subkeys.
    fn is_empty(&self) -> io::Result<bool> {
        let (mut subkeys, mut values) = (0, 0);
        check(unsafe {
            RegQueryInfoKeyW(
                self.0,
                null_mut(),
                null_mut(),
                null(),
                &mut subkeys,
                null_mut(),
                null_mut(),
                &mut values,
                null_mut(),
                null_mut(),
                null_mut(),
                null_mut(),
            )
        })?;
        Ok(subkeys == 0 && values == 0)
    }
}

impl Drop for Key {
    fn drop(&mut self) {
        unsafe { RegCloseKey(self.0) };
    }
}

/// Fails on a key that has subkeys.
fn delete_empty_key(path: &str) -> io::Result<()> {
    check_gone(unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, wide(path).as_ptr()) })
}

fn delete_tree(path: &str) -> io::Result<()> {
    check_gone(unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, wide(path).as_ptr()) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    const EXE: &str = r"C:\apps\emde.exe";

    /// A throwaway stand-in for `Software\Classes`, outside it, removed on drop. These tests must
    /// never touch the real file type keys.
    struct Classes(String);

    impl Classes {
        fn new() -> Classes {
            static NEXT: AtomicU32 = AtomicU32::new(0);
            let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            let root = format!(r"Software\emde-test-{}-{nanos}-{n}", std::process::id());
            Key::create(&root).unwrap();
            Classes(root)
        }

        fn path(&self, sub: &str) -> String {
            format!(r"{}\{sub}", self.0)
        }

        fn put(&self, sub: &str, name: &str, data: &str) {
            Key::create(&self.path(sub)).unwrap().set(name, &Value::string(data)).unwrap();
        }

        fn get(&self, sub: &str, name: &str) -> Option<Value> {
            Key::open(&self.path(sub)).unwrap()?.get(name).unwrap()
        }

        fn has(&self, sub: &str) -> bool {
            Key::open(&self.path(sub)).unwrap().is_some()
        }

        fn register(&self) {
            register(&self.0, EXE).unwrap();
        }

        fn unregister(&self) {
            unregister(&self.0).unwrap();
        }

        /// What emde 0.1.0 and earlier wrote: no saved defaults.
        fn register_as_older_emde(&self) {
            self.put(PROG_ID, DEFAULT, "Markdown Document");
            self.put(r"emde.markdown\shell\open\command", DEFAULT, "old");
            self.put(r"emde.markdown\DefaultIcon", DEFAULT, "old");
            for ext in EXTENSIONS {
                self.put(ext, DEFAULT, PROG_ID);
            }
        }

        fn assert_nothing_left(&self) {
            for sub in [PROG_ID].into_iter().chain(EXTENSIONS) {
                assert!(!self.has(sub), "{sub}");
            }
        }
    }

    impl Drop for Classes {
        fn drop(&mut self) {
            let _ = delete_tree(&self.0);
        }
    }

    fn string(s: &str) -> Option<Value> {
        Some(Value::string(s))
    }

    #[test]
    fn register_points_every_extension_at_emde() {
        let c = Classes::new();
        c.register();
        for ext in EXTENSIONS {
            assert_eq!(c.get(ext, DEFAULT), string(PROG_ID), "{ext}");
        }
        assert_eq!(c.get(PROG_ID, DEFAULT), string("Markdown Document"));
        assert_eq!(c.get(r"emde.markdown\shell\open\command", DEFAULT), string(r#""C:\apps\emde.exe" "%1""#));
        assert_eq!(c.get(r"emde.markdown\DefaultIcon", DEFAULT), string(r#""C:\apps\emde.exe",0"#));
    }

    #[test]
    fn unregister_removes_keys_that_only_emde_added() {
        let c = Classes::new();
        c.register();
        c.unregister();
        c.assert_nothing_left();
    }

    #[test]
    fn unregister_restores_each_previous_default_with_its_type() {
        use windows_sys::Win32::System::Registry::REG_EXPAND_SZ;
        let c = Classes::new();
        let expand = Value { kind: REG_EXPAND_SZ, ..Value::string("%OTHER%") };
        c.put(".md", DEFAULT, "other.md");
        Key::create(&c.path(".markdown")).unwrap().set(DEFAULT, &expand).unwrap();
        c.put(".mdown", DEFAULT, "");
        c.register();
        c.unregister();
        assert_eq!(c.get(".md", DEFAULT), string("other.md"));
        assert_eq!(c.get(".markdown", DEFAULT), Some(expand));
        assert_eq!(c.get(".mdown", DEFAULT), string(""));
        assert!(!c.has(PROG_ID));
    }

    #[test]
    fn other_apps_keys_and_values_are_left_alone() {
        let c = Classes::new();
        c.put(".md", "Content Type", "text/markdown");
        c.put(r".md\OpenWithProgids", "other.md", "");
        c.put(r".markdown\ShellNew", "NullFile", "");
        c.put("other.md", DEFAULT, "Other");
        c.register();
        c.unregister();
        assert_eq!(c.get(".md", "Content Type"), string("text/markdown"));
        assert_eq!(c.get(".md", DEFAULT), None);
        assert_eq!(c.get(r".md\OpenWithProgids", "other.md"), string(""));
        assert_eq!(c.get(r".markdown\ShellNew", "NullFile"), string(""));
        assert_eq!(c.get("other.md", DEFAULT), string("Other"));
        assert!(!c.has(".mdown"));
    }

    #[test]
    fn unregister_keeps_a_default_another_app_set_afterwards() {
        let c = Classes::new();
        c.put(".md", DEFAULT, "first.md");
        c.register();
        c.put(".md", DEFAULT, "later.md");
        c.unregister();
        assert_eq!(c.get(".md", DEFAULT), string("later.md"));

        // Registering again takes it over, and it is then the one to give back.
        c.register();
        c.put(".md", DEFAULT, "latest.md");
        c.register();
        c.unregister();
        assert_eq!(c.get(".md", DEFAULT), string("latest.md"));
    }

    #[test]
    fn a_default_removed_between_registrations_does_not_come_back() {
        let c = Classes::new();
        c.put(".md", DEFAULT, "other.md");
        c.register();
        Key::open(&c.path(".md")).unwrap().unwrap().delete_value(DEFAULT).unwrap();
        c.register();
        c.unregister();
        assert!(!c.has(".md"));
    }

    #[test]
    fn repeated_register_and_unregister() {
        let c = Classes::new();
        c.put(".md", DEFAULT, "other.md");
        for _ in 0..2 {
            c.register();
            c.register();
            c.unregister();
            c.unregister();
            assert_eq!(c.get(".md", DEFAULT), string("other.md"));
            assert!(!c.has(PROG_ID) && !c.has(".markdown") && !c.has(".mdown"));
        }
    }

    #[test]
    fn unregister_without_a_registration_changes_nothing() {
        let c = Classes::new();
        c.put(".md", DEFAULT, "other.md");
        Key::create(&c.path(".markdown")).unwrap();
        c.unregister();
        assert_eq!(c.get(".md", DEFAULT), string("other.md"));
        assert!(c.has(".markdown"));
        assert!(!c.has(".mdown") && !c.has(PROG_ID));
    }

    #[test]
    fn a_registration_by_an_older_emde_is_removed() {
        let c = Classes::new();
        c.register_as_older_emde();
        c.put(".md", "Content Type", "text/markdown");
        c.unregister();
        assert_eq!(c.get(".md", "Content Type"), string("text/markdown"));
        assert_eq!(c.get(".md", DEFAULT), None);
        assert!(!c.has(".markdown") && !c.has(".mdown") && !c.has(PROG_ID));
    }

    #[test]
    fn registering_over_an_older_emde_does_not_save_emde_as_the_previous_default() {
        let c = Classes::new();
        c.register_as_older_emde();
        c.register();
        c.unregister();
        c.assert_nothing_left();
    }
}
