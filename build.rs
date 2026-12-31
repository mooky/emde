//! Embeds the manifest, assets/emde.ico and the version information in the executable. The MSVC linker takes compiled resource (.res)
//! files directly, so this writes one itself instead of needing rc.exe or a crate.

use std::{env, fs, path::PathBuf};

const RT_ICON: u16 = 3;
const RT_GROUP_ICON: u16 = 14;
const RT_VERSION: u16 = 16;
/// The icon group's resource id; main.rs loads the window icons by it.
const ICON_ID: u16 = 1;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=assets/emde.ico");
    println!("cargo:rerun-if-changed=LICENSE");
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
    push(&mut res, RT_VERSION, 1, 0x0030, &version_info());

    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("resources.res");
    fs::write(&out, res).expect("write resources.res");
    println!("cargo:rustc-link-arg-bins={}", out.display());
}

/// The VS_VERSIONINFO block behind the exe's file properties, with the version from Cargo.toml.
fn version_info() -> Vec<u8> {
    let version = env::var("CARGO_PKG_VERSION").unwrap();
    let part = |name: &str| env::var(name).unwrap().parse::<u32>().unwrap();
    let high = part("CARGO_PKG_VERSION_MAJOR") << 16 | part("CARGO_PKG_VERSION_MINOR");
    let low = part("CARGO_PKG_VERSION_PATCH") << 16;
    // VS_FIXEDFILEINFO: signature, structure version, file and product version, flags mask,
    // flags, OS (Windows NT), type (application), subtype and date.
    let fixed: Vec<u8> = [0xFEEF_04BD, 0x0001_0000, high, low, high, low, 0x3F, 0, 0x0004_0004, 1, 0, 0, 0]
        .iter()
        .flat_map(|v: &u32| v.to_le_bytes())
        .collect();
    // The licence holds the copyright line, so the two cannot differ.
    let license = fs::read_to_string("LICENSE").expect("LICENSE");
    let copyright = license.lines().find(|l| l.starts_with("Copyright")).expect("a copyright line in LICENSE");
    let strings: Vec<Vec<u8>> = [
        ("FileDescription", "emde"),
        ("FileVersion", version.as_str()),
        ("InternalName", "emde"),
        ("LegalCopyright", copyright),
        ("OriginalFilename", "emde.exe"),
        ("ProductName", "emde"),
        ("ProductVersion", version.as_str()),
    ]
    .iter()
    .map(|(key, value)| {
        let value = utf16(value);
        // A string's value length is counted in UTF-16 units, not bytes.
        block(key, 1, value.len() / 2, &value, &[])
    })
    .collect();
    // US English, Unicode: the key of the string table and the matching translation entry.
    let table = block("040904B0", 1, 0, &[], &strings);
    let translation = block("Translation", 0, 4, &[0x09, 0x04, 0xB0, 0x04], &[]);
    let children = [block("StringFileInfo", 1, 0, &[], &[table]), block("VarFileInfo", 1, 0, &[], &[translation])];
    block("VS_VERSION_INFO", 0, fixed.len(), &fixed, &children)
}

/// A null-terminated UTF-16 string.
fn utf16(text: &str) -> Vec<u8> {
    text.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect()
}

/// One node of the version block: length, value length, type, key, value, then the children,
/// with the value and every child starting on a 4-byte boundary.
fn block(key: &str, kind: u16, value_length: usize, value: &[u8], children: &[Vec<u8>]) -> Vec<u8> {
    let mut out = vec![0, 0];
    out.extend_from_slice(&(value_length as u16).to_le_bytes());
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend(utf16(key));
    out.resize(out.len().next_multiple_of(4), 0);
    out.extend_from_slice(value);
    for child in children {
        out.resize(out.len().next_multiple_of(4), 0);
        out.extend_from_slice(child);
    }
    let length = out.len() as u16;
    out[..2].copy_from_slice(&length.to_le_bytes());
    out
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
