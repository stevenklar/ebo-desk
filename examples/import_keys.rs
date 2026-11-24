//! Store payload_key / sign_key in Windows Credential Manager for EBO Desk.
//! Usage: cargo run --example import_keys -- <file>
//! The file has two lines: `payload_key=...` and `sign_key=...`.
fn main() {
    let path = std::env::args().nth(1).expect("usage: import_keys <file>");
    let text = std::fs::read_to_string(path).expect("read file");
    for line in text.lines() {
        if let Some((k, v)) = line.split_once('=') {
            let (k, v) = (k.trim(), v.trim_end_matches(['\r', '\n']));
            if k == "payload_key" || k == "sign_key" {
                assert_eq!(v.len(), 16, "{k} must be 16 characters");
                keyring::Entry::new("ebo-desk", k).unwrap().set_password(v).unwrap();
                println!("saved {k} ({} chars)", v.len());
            }
        }
    }
}
