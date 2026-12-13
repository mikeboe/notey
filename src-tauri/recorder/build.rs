//! Links clang's runtime on macOS.
//!
//! ggml's Metal backend uses `@available(...)`, which newer clangs compile to
//! a call to `__isPlatformVersionAtLeast` in `libclang_rt.osx.a`. rustc links
//! with `-nodefaultlibs`, so that runtime is not pulled in and the sidecar
//! fails to link ("Undefined symbols: ___isPlatformVersionAtLeast").

use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let Ok(out) = Command::new("xcrun")
        .args(["clang", "--print-runtime-dir"])
        .output()
    else {
        println!("cargo:warning=xcrun not found; not linking libclang_rt.osx.a");
        return;
    };
    let dir = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    if !out.status.success() || !std::path::Path::new(&dir).join("libclang_rt.osx.a").exists() {
        println!("cargo:warning=libclang_rt.osx.a not found under {dir:?}");
        return;
    }
    println!("cargo:rustc-link-search=native={dir}");
    println!("cargo:rustc-link-lib=static=clang_rt.osx");
}
