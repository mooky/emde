//! Embeds the manifest and assets/emde.ico in the executable. The MSVC linker takes compiled resource (.res)
//! files directly, so this writes one itself instead of needing rc.exe or a crate.

use std::{env, fs, path::PathBuf};

const RT_ICON: u16 = 3;
const RT_GROUP_ICON: u16 = 14;
/// The icon group's resource id; main.rs loads the window icons by it.
const ICON_ID: u16 = 1;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=assets/emde.ico");
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        return;
    }

    println!("cargo:rerun-if-changed=assets/emde.manifest");
    let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("assets/emde.manifest");
    println!("cargo:rustc-link-arg-bins=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg-bins=/MANIFESTINPUT:{}", manifest.display());

    let ico = fs::read("assets/emde.ico").expect("assets/emde.ico");
    let u16_at = |i: usize| u16::from_le_bytes([ico[i], ico[i + 1]]);
    let u32_at = |i: usize| u32::from_le_bytes([ico[i], ico[i + 1], ico[i + 2], ico[i + 3]]) as usize;
    let count = u16_at(4);

    let mut res = Vec::new();
    // A .res file starts with an empty entry that marks it as 32-bit.
    push(&mut res, 0, 0, 0, &[]);
    // The group directory matches the .ico one, with a resource id in place of the file offset.
    let mut group = ico[..6].to_vec();
    for i in 0..count {
        let entry = 6 + 16 * usize::from(i);
        let (len, offset) = (u32_at(entry + 8), u32_at(entry + 12));
        push(&mut res, RT_ICON, i + 1, 0x1010, &ico[offset..offset + len]);
        group.extend_from_slice(&ico[entry..entry + 12]);
        group.extend_from_slice(&(i + 1).to_le_bytes());
    }
    push(&mut res, RT_GROUP_ICON, ICON_ID, 0x1030, &group);

    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("icon.res");
    fs::write(&out, res).expect("write icon.res");
    println!("cargo:rustc-link-arg-bins={}", out.display());
}

fn push(res: &mut Vec<u8>, kind: u16, id: u16, flags: u16, data: &[u8]) {
    let language: u16 = if kind == 0 { 0 } else { 0x0409 };
    res.extend_from_slice(&(data.len() as u32).to_le_bytes());
    res.extend_from_slice(&32u32.to_le_bytes()); // header size
    for v in [0xFFFF, kind, 0xFFFF, id, 0, 0, flags, language, 0, 0, 0, 0] {
        res.extend_from_slice(&v.to_le_bytes());
    }
    res.extend_from_slice(data);
    res.resize(res.len().next_multiple_of(4), 0);
}
