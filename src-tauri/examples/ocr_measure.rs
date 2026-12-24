//! OCR measurement helper for `scripts/ocr-report.mjs`.
//!
//! Runs the same device reader the app uses (`src/ocr.rs`) over a directory of
//! sample images and prints one JSON line per sample on stdout:
//!
//! ```text
//! {"status":{"engine":"windows-ocr","langs":["en-US"]}}
//! {"name":"receipt-en.png","ok":true,"text":"...","confidence":null}
//! {"name":"other.png","ok":false,"error":"..."}
//! ```
//!
//! The accuracy numbers are computed by the Node script with `src/lib/ocr.ts`,
//! so this helper only reads and reports — it does not duplicate the
//! arithmetic. It is not part of `npm run verify`: like the report, it needs
//! samples only the owner can supply and check. `npm run clippy` does compile
//! it (`--all-targets`), so it cannot rot unnoticed.
//!
//! It includes `src/ocr.rs` directly instead of linking the whole app library:
//! this is a measurement tool, and linking the Tauri app for it would make the
//! measurement need the whole desktop build.

#[path = "../src/ocr.rs"]
mod ocr;

use std::env;
use std::fs;
use std::path::Path;

fn is_image(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff"]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn main() {
    let dir = env::args()
        .nth(1)
        .unwrap_or_else(|| "docs/ocr-samples".to_string());
    println!("{}", serde_json::json!({ "status": ocr::status() }));

    let entries = match fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) => {
            eprintln!("cannot read {dir}: {error}");
            std::process::exit(1);
        }
    };
    let mut names: Vec<String> = entries
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| is_image(name))
        .collect();
    names.sort();

    for name in names {
        let path = Path::new(&dir).join(&name);
        match fs::read(&path) {
            Ok(bytes) => match ocr::recognize(&bytes) {
                Ok(read) => println!(
                    "{}",
                    serde_json::json!({
                        "name": name,
                        "ok": true,
                        "text": read.text,
                        "confidence": read.confidence,
                    })
                ),
                Err(error) => println!(
                    "{}",
                    serde_json::json!({ "name": name, "ok": false, "error": error })
                ),
            },
            Err(error) => println!(
                "{}",
                serde_json::json!({ "name": name, "ok": false, "error": error.to_string() })
            ),
        }
    }
}
