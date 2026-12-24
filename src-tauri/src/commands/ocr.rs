//! The text reader commands: the device's own reader reports what it can read
//! (`ocr_status`) and reads one page image handed over as a raw body
//! (`ocr_recognize`). Recognition runs off the IPC thread; nothing here writes
//! anything — the renderer stores the text it gets back.

use tauri::ipc::Request;

use super::{raw_body, CmdResult};
use crate::messages::Refusal;
use crate::ocr::{OcrRead, OcrStatus, NO_ENGINE_ID};

/// The per-page ceiling: the same 25 MiB the photo save path accepts, because
/// a page is a stored photo and a reader has no use for a larger body.
const MAX_OCR_PAGE_BYTES: usize = 25 * 1024 * 1024;

/// What reader this device has, and which languages it can read.
#[tauri::command]
pub async fn ocr_status() -> CmdResult<OcrStatus> {
    Ok(crate::ocr::status())
}

/// Read the words from one page image.
///
/// The bytes arrive as the RAW request body, like `photo_save`: a page is up
/// to 25 MiB, and a JSON number array of that is far too large for IPC. The
/// return is `{ text, confidence }`; an engine failure is a keyed refusal,
/// never a fake empty page.
#[tauri::command]
pub async fn ocr_recognize(request: Request<'_>) -> CmdResult<OcrRead> {
    let bytes = raw_body(&request)?;
    if bytes.len() > MAX_OCR_PAGE_BYTES {
        return Err(Refusal::new("rust.error.ocrTooLarge")
            .with(
                "size",
                format!("{:.1}", bytes.len() as f64 / (1024.0 * 1024.0)),
            )
            .with("limit", format!("{}", MAX_OCR_PAGE_BYTES / (1024 * 1024))));
    }
    if crate::ocr::status().engine == NO_ENGINE_ID {
        return Err(Refusal::new("rust.error.ocrUnavailable"));
    }
    let result = tauri::async_runtime::spawn_blocking(move || crate::ocr::recognize(&bytes))
        .await
        .map_err(|e| Refusal::from(e.to_string()))?;
    result.map_err(|detail| Refusal::new("rust.error.ocrFailed").with("detail", detail))
}
