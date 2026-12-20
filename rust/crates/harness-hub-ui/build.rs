//! Writes the Windows resource file (.res) with the app icon and version fields.
//!
//! link.exe accepts .res files directly, so no resource compiler and no extra crate is needed.

#[path = "src/icon.rs"]
mod icon;

use std::env;
use std::fs;
use std::path::PathBuf;

const ICON_SIZES: [u32; 5] = [16, 32, 48, 64, 256];
const LANGUAGE_EN_US: u16 = 0x0409;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=src/icon.rs");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows")
        || env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc")
    {
        return;
    }
    let out_dir = env::var_os("OUT_DIR").expect("Cargo sets OUT_DIR for build scripts");
    let path = PathBuf::from(out_dir).join("harness-hub-ui.res");
    fs::write(&path, build_resource(env!("CARGO_PKG_VERSION")))
        .expect("write Windows resource file");
    println!("cargo:rustc-link-arg-bins={}", path.display());
}

fn build_resource(version: &str) -> Vec<u8> {
    let mut out = Vec::new();
    // The mandatory empty first resource entry.
    push_u32(&mut out, 0);
    push_u32(&mut out, 0x20);
    push_u32(&mut out, 0x0000_FFFF);
    push_u32(&mut out, 0x0000_FFFF);
    out.resize(out.len() + 16, 0);

    let icons: Vec<Vec<u8>> = ICON_SIZES.iter().map(|&size| icon_dib(size)).collect();
    for (index, dib) in icons.iter().enumerate() {
        push_resource(&mut out, 3, index as u32 + 1, dib);
    }
    push_resource(&mut out, 14, 1, &icon_group(&icons));
    push_resource(&mut out, 16, 1, &version_info(version));
    out
}

fn push_resource(out: &mut Vec<u8>, res_type: u32, id: u32, data: &[u8]) {
    push_u32(out, data.len() as u32);
    push_u32(out, 0x20);
    push_u32(out, 0xFFFF | (res_type << 16));
    push_u32(out, 0xFFFF | (id << 16));
    push_u32(out, 0); // DataVersion
    push_u16(out, 0x1030); // MemoryFlags: movable, pure, discardable
    push_u16(out, LANGUAGE_EN_US);
    push_u32(out, 0); // Version
    push_u32(out, 0); // Characteristics
    out.extend_from_slice(data);
    pad4(out);
}

fn icon_dib(size: u32) -> Vec<u8> {
    let pixels = icon::rgba(size);
    let side = size as usize;
    let mask_stride = side.div_ceil(32) * 4;
    let mut out = Vec::with_capacity(40 + side * side * 4 + mask_stride * side);
    push_u32(&mut out, 40); // BITMAPINFOHEADER.biSize
    push_u32(&mut out, size); // biWidth
    push_u32(&mut out, size * 2); // biHeight: colour bitmap plus AND mask
    push_u16(&mut out, 1); // biPlanes
    push_u16(&mut out, 32); // biBitCount
    push_u32(&mut out, 0); // biCompression: BI_RGB
    push_u32(&mut out, 0); // biSizeImage
    for _ in 0..4 {
        push_u32(&mut out, 0); // biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant
    }
    for row in (0..side).rev() {
        for x in 0..side {
            let at = (row * side + x) * 4;
            out.extend_from_slice(&[pixels[at + 2], pixels[at + 1], pixels[at], pixels[at + 3]]);
        }
    }
    for row in (0..side).rev() {
        let mut line = vec![0u8; mask_stride];
        for x in 0..side {
            if pixels[(row * side + x) * 4 + 3] == 0 {
                line[x / 8] |= 0x80 >> (x % 8);
            }
        }
        out.extend_from_slice(&line);
    }
    out
}

fn icon_group(icons: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::with_capacity(6 + icons.len() * 14);
    push_u16(&mut out, 0); // idReserved
    push_u16(&mut out, 1); // idType: icon
    push_u16(&mut out, icons.len() as u16);
    for (index, dib) in icons.iter().enumerate() {
        let size = ICON_SIZES[index];
        let dimension = if size >= 256 { 0 } else { size as u8 };
        out.push(dimension);
        out.push(dimension);
        out.push(0); // bColorCount
        out.push(0); // bReserved
        push_u16(&mut out, 1); // wPlanes
        push_u16(&mut out, 32); // wBitCount
        push_u32(&mut out, dib.len() as u32);
        push_u16(&mut out, index as u16 + 1); // nID
    }
    out
}

fn version_info(version: &str) -> Vec<u8> {
    let mut out = Vec::new();
    let start = begin_block(&mut out, 52, 0);
    out.extend_from_slice(&utf16z("VS_VERSION_INFO"));
    pad4(&mut out);
    out.extend_from_slice(&fixed_file_info(version));
    let table = string_table(&[
        ("FileDescription", "Agent Hub"),
        ("FileVersion", version),
        ("ProductName", "Agent Hub"),
        ("ProductVersion", version),
    ]);
    out.extend_from_slice(&string_file_info(&table));
    out.extend_from_slice(&var_file_info());
    finish_block(&mut out, start);
    out
}

fn fixed_file_info(version: &str) -> Vec<u8> {
    let [major, minor, patch, build] = parse_version(version);
    let file_ms = (u32::from(major) << 16) | u32::from(minor);
    let file_ls = (u32::from(patch) << 16) | u32::from(build);
    let mut out = Vec::with_capacity(52);
    for word in [
        0xFEEF_04BD, // dwSignature
        0x0001_0000, // dwStrucVersion
        file_ms,
        file_ls,
        file_ms,
        file_ls,
        0x0000_003F, // dwFileFlagsMask
        0,           // dwFileFlags
        0x0004_0004, // dwFileOS: VOS_NT_WINDOWS32
        1,           // dwFileType: VFT_APP
        0,           // dwFileSubtype
        0,           // dwFileDateMS
        0,           // dwFileDateLS
    ] {
        push_u32(&mut out, word);
    }
    out
}

fn parse_version(version: &str) -> [u16; 4] {
    let mut parts = [0u16; 4];
    for (index, part) in version.split('.').take(4).enumerate() {
        let digits: String = part.chars().take_while(char::is_ascii_digit).collect();
        parts[index] = digits.parse().unwrap_or(0);
    }
    parts
}

fn string_file_info(table: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let start = begin_block(&mut out, 0, 1);
    out.extend_from_slice(&utf16z("StringFileInfo"));
    pad4(&mut out);
    out.extend_from_slice(table);
    finish_block(&mut out, start);
    out
}

fn string_table(entries: &[(&str, &str)]) -> Vec<u8> {
    let mut out = Vec::new();
    let start = begin_block(&mut out, 0, 1);
    out.extend_from_slice(&utf16z("040904b0"));
    pad4(&mut out);
    for &(key, value) in entries {
        out.extend_from_slice(&version_string(key, value));
    }
    finish_block(&mut out, start);
    out
}

fn version_string(key: &str, value: &str) -> Vec<u8> {
    let mut out = Vec::new();
    let value_length = (value.encode_utf16().count() + 1) as u16;
    let start = begin_block(&mut out, value_length, 1);
    out.extend_from_slice(&utf16z(key));
    pad4(&mut out);
    out.extend_from_slice(&utf16z(value));
    pad4(&mut out);
    finish_block(&mut out, start);
    out
}

fn var_file_info() -> Vec<u8> {
    let mut translation = Vec::new();
    let start = begin_block(&mut translation, 4, 0);
    translation.extend_from_slice(&utf16z("Translation"));
    pad4(&mut translation);
    push_u16(&mut translation, LANGUAGE_EN_US);
    push_u16(&mut translation, 0x04B0); // Unicode code page
    finish_block(&mut translation, start);

    let mut out = Vec::new();
    let start = begin_block(&mut out, 0, 1);
    out.extend_from_slice(&utf16z("VarFileInfo"));
    pad4(&mut out);
    out.extend_from_slice(&translation);
    finish_block(&mut out, start);
    out
}

fn begin_block(out: &mut Vec<u8>, value_length: u16, kind: u16) -> usize {
    let start = out.len();
    push_u16(out, 0); // wLength placeholder
    push_u16(out, value_length);
    push_u16(out, kind);
    start
}

fn finish_block(out: &mut [u8], start: usize) {
    let length = (out.len() - start) as u16;
    let bytes = length.to_le_bytes();
    out[start] = bytes[0];
    out[start + 1] = bytes[1];
}

fn utf16z(text: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len() * 2 + 2);
    for unit in text.encode_utf16() {
        out.extend_from_slice(&unit.to_le_bytes());
    }
    out.extend_from_slice(&0u16.to_le_bytes());
    out
}

fn pad4(out: &mut Vec<u8>) {
    while !out.len().is_multiple_of(4) {
        out.push(0);
    }
}

fn push_u16(out: &mut Vec<u8>, value: u16) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn push_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}
