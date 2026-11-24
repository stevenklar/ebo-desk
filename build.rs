use std::path::PathBuf;

fn main() {
    // C++ bridge over the Agora Native SDK (see native/agora_shim.cpp).
    cc::Build::new()
        .cpp(true)
        .file("native/agora_shim.cpp")
        .include("agora/include")
        .flag_if_supported("/std:c++17")
        .flag_if_supported("/EHsc")
        .compile("agora_shim");
    let root = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    println!("cargo:rustc-link-search=native={}", root.join("agora/lib").display());
    println!("cargo:rustc-link-lib=dylib=agora_rtc_sdk.dll");
    println!("cargo:rerun-if-changed=native/agora_shim.cpp");

    // Put the Agora DLLs next to the exe (target/<profile>/).
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let profile_dir = out.ancestors().nth(3).unwrap().to_path_buf();
    if let Ok(rd) = std::fs::read_dir(root.join("agora/bin")) {
        for e in rd.flatten() {
            let dst = profile_dir.join(e.file_name());
            if !dst.exists() {
                let _ = std::fs::copy(e.path(), dst);
            }
        }
    }

    tauri_build::build()
}
