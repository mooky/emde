//! The built emde.exe has to report the version in Cargo.toml, with the licence's copyright line,
//! in its Windows file properties.
#![cfg(all(windows, target_env = "msvc"))]

use std::{ffi::c_void, ptr, slice};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO,
};

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// The value at `path` in a version block, with its length as Windows gives it.
fn query(info: &[u8], path: &str) -> (*const c_void, usize) {
    let mut value = ptr::null_mut();
    let mut length = 0;
    let found = unsafe { VerQueryValueW(info.as_ptr().cast(), wide(path).as_ptr(), &mut value, &mut length) };
    assert!(found != 0 && length != 0, "emde.exe has no {path}");
    (value, length as usize)
}

/// One of the strings on the Details tab. Its length is in UTF-16 units, with the terminator.
fn string(info: &[u8], key: &str) -> String {
    let (value, length) = query(info, &format!(r"\StringFileInfo\040904B0\{key}"));
    let units = unsafe { slice::from_raw_parts(value.cast::<u16>(), length) };
    String::from_utf16(units).unwrap().trim_end_matches('\0').to_owned()
}

#[test]
fn exe_properties_match_cargo_toml_and_licence() {
    let exe = wide(env!("CARGO_BIN_EXE_emde"));
    let size = unsafe { GetFileVersionInfoSizeW(exe.as_ptr(), ptr::null_mut()) };
    assert_ne!(size, 0, "emde.exe has no version information");
    let mut info = vec![0u8; size as usize];
    assert_ne!(unsafe { GetFileVersionInfoW(exe.as_ptr(), 0, size, info.as_mut_ptr().cast()) }, 0);

    let version = env!("CARGO_PKG_VERSION");
    assert_eq!(string(&info, "FileVersion"), version);
    assert_eq!(string(&info, "ProductVersion"), version);
    assert_eq!(string(&info, "ProductName"), "emde");
    assert_eq!(string(&info, "FileDescription"), "emde");
    let copyright = include_str!("../LICENSE").lines().find(|l| l.starts_with("Copyright")).unwrap();
    assert_eq!(string(&info, "LegalCopyright"), copyright);

    // The numbers behind "File version" on the Details tab, apart from the strings above.
    let (value, length) = query(&info, r"\");
    assert_eq!(length, size_of::<VS_FIXEDFILEINFO>());
    let fixed = unsafe { ptr::read_unaligned(value.cast::<VS_FIXEDFILEINFO>()) };
    let dotted = |high: u32, low: u32| format!("{}.{}.{}", high >> 16, high & 0xFFFF, low >> 16);
    assert_eq!(dotted(fixed.dwFileVersionMS, fixed.dwFileVersionLS), version);
    assert_eq!(dotted(fixed.dwProductVersionMS, fixed.dwProductVersionLS), version);
}
