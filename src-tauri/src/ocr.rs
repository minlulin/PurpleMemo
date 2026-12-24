//! The device text-reader seam: reading words off a page photo, on this
//! device only.
//!
//! On Windows the reader is the OS's own `Windows.Media.Ocr` — built in,
//! offline, and no model ships with the app. On every other target (Android
//! today) this build has no reader, so `recognize` refuses instead of
//! returning an empty string that would read as "the page is blank". The
//! frontend asks `ocr_status` first and only offers the button when a reader
//! is there (`src/lib/ocr.ts`).
//!
//! The platform-free parts — status shape, the engine id chosen from the
//! recognizer languages, the empty-page refusal — are tested on every target.
//! The real accuracy of the Windows reader is measured by
//! `scripts/ocr-report.mjs` through `examples/ocr_measure.rs` and recorded in
//! `docs/OCR_MEASUREMENT.md`; nothing here claims a language by itself.

use serde::{Deserialize, Serialize};

/// Engine id when no reader is available. Mirrors `NO_OCR_ENGINE_ID` in
/// `src/lib/ocr.ts`.
pub const NO_ENGINE_ID: &str = "none";

/// Engine id of the Windows built-in reader. Mirrors `WINDOWS_OCR_ENGINE_ID`.
pub const WINDOWS_ENGINE_ID: &str = "windows-ocr";

/// What the device can read: the engine id and the languages it reports.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrStatus {
    pub engine: String,
    pub langs: Vec<String>,
}

/// What one page read: the text, and a confidence when the engine reports one.
/// Windows OCR does not report a mean confidence, so `confidence` is `None`
/// there — "it does not say", never zero.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrRead {
    pub text: String,
    pub confidence: Option<f64>,
}

/// Pick the engine from the recognizer languages the platform reports.
///
/// An empty language list means no reader can run, so the status names the
/// refusing engine and carries no languages. Only Windows reports languages
/// into this function.
pub fn engine_for_langs(langs: Vec<String>) -> OcrStatus {
    if langs.is_empty() {
        OcrStatus {
            engine: NO_ENGINE_ID.to_string(),
            langs: Vec::new(),
        }
    } else {
        OcrStatus {
            engine: WINDOWS_ENGINE_ID.to_string(),
            langs,
        }
    }
}

/// The reader available on this device right now.
pub fn status() -> OcrStatus {
    platform::status()
}

/// Read the text from one page image. An empty page is refused on every
/// target before any platform call: "no bytes" is not the same as "no words".
pub fn recognize(bytes: &[u8]) -> Result<OcrRead, String> {
    if bytes.is_empty() {
        return Err("the page had no image bytes".to_string());
    }
    platform::recognize(bytes)
}

#[cfg(windows)]
mod platform {
    use super::{OcrRead, OcrStatus};
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat};
    use windows::Media::Ocr::OcrEngine;
    use windows::Security::Cryptography::CryptographicBuffer;
    use windows::Storage::Streams::InMemoryRandomAccessStream;

    pub fn status() -> OcrStatus {
        crate::ocr::engine_for_langs(available_langs())
    }

    fn available_langs() -> Vec<String> {
        let Ok(list) = OcrEngine::AvailableRecognizerLanguages() else {
            return Vec::new();
        };
        let count = list.Size().unwrap_or(0);
        (0..count)
            .filter_map(|index| list.GetAt(index).ok())
            .filter_map(|language| language.LanguageTag().ok())
            .map(|tag| tag.to_string_lossy())
            .filter(|tag| !tag.trim().is_empty())
            .collect()
    }

    /// The user-profile languages first, then the first installed recognizer
    /// language — a profile whose display language has no OCR pack still gets
    /// the reader that is installed.
    fn engine() -> Result<OcrEngine, String> {
        if let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() {
            return Ok(engine);
        }
        let langs = available_langs();
        let tag = langs
            .first()
            .ok_or_else(|| "no text reader language is installed".to_string())?;
        let language =
            Language::CreateLanguage(&HSTRING::from(tag.as_str())).map_err(|e| e.to_string())?;
        OcrEngine::TryCreateFromLanguage(&language).map_err(|e| e.to_string())
    }

    pub fn recognize(bytes: &[u8]) -> Result<OcrRead, String> {
        let stream = InMemoryRandomAccessStream::new().map_err(|e| e.to_string())?;
        let buffer = CryptographicBuffer::CreateFromByteArray(bytes).map_err(|e| e.to_string())?;
        stream
            .WriteAsync(&buffer)
            .map_err(|e| e.to_string())?
            .join()
            .map_err(|e| e.to_string())?;
        stream.Seek(0).map_err(|e| e.to_string())?;
        let decoder = BitmapDecoder::CreateAsync(&stream)
            .map_err(|e| e.to_string())?
            .join()
            .map_err(|e| e.to_string())?;
        let bitmap = decoder
            .GetSoftwareBitmapConvertedAsync(
                BitmapPixelFormat::Bgra8,
                BitmapAlphaMode::Premultiplied,
            )
            .map_err(|e| e.to_string())?
            .join()
            .map_err(|e| e.to_string())?;
        let result = engine()?
            .RecognizeAsync(&bitmap)
            .map_err(|e| e.to_string())?
            .join()
            .map_err(|e| e.to_string())?;
        // Join the recognized lines with newlines ourselves: `OcrResult.Text`
        // flattens them to spaces on some builds, and the page's line
        // structure is what a reader (and the accuracy report) expects. A page
        // with no non-blank line yields empty text, never a placeholder.
        let lines = result.Lines().map_err(|e| e.to_string())?;
        let count = lines.Size().unwrap_or(0);
        let mut parts: Vec<String> = Vec::new();
        for index in 0..count {
            if let Ok(line) = lines.GetAt(index) {
                if let Ok(text) = line.Text() {
                    let text = text.to_string_lossy();
                    if !text.trim().is_empty() {
                        parts.push(text);
                    }
                }
            }
        }
        // Windows.Media.Ocr reports words and boxes, not a mean confidence:
        // `None` is "it does not say".
        Ok(OcrRead {
            text: parts.join("\n"),
            confidence: None,
        })
    }
}

#[cfg(not(windows))]
mod platform {
    use super::{OcrRead, OcrStatus, NO_ENGINE_ID};

    pub fn status() -> OcrStatus {
        OcrStatus {
            engine: NO_ENGINE_ID.to_string(),
            langs: Vec::new(),
        }
    }

    pub fn recognize(_bytes: &[u8]) -> Result<OcrRead, String> {
        Err("no text reader is installed on this device".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_engine_id_follows_the_recognizer_languages() {
        assert_eq!(
            engine_for_langs(Vec::new()),
            OcrStatus {
                engine: NO_ENGINE_ID.to_string(),
                langs: Vec::new(),
            }
        );
        let status = engine_for_langs(vec!["en-US".to_string()]);
        assert_eq!(status.engine, WINDOWS_ENGINE_ID);
        assert_eq!(status.langs, vec!["en-US".to_string()]);
    }

    #[test]
    fn an_empty_page_is_refused_not_read_as_blank() {
        let error = recognize(&[]).expect_err("an empty page must be refused");
        assert!(error.contains("no image bytes"), "{error}");
    }

    #[test]
    fn bytes_that_are_not_an_image_are_refused_not_read_as_blank() {
        // Garbage bytes must fail: "the reader could not decode this" is not
        // "the page has no words". Holds on every target — Windows fails at
        // decode, the refusing targets fail at the engine check.
        let error = recognize(&[0, 1, 2, 3]).expect_err("garbage bytes must be refused");
        assert!(!error.trim().is_empty());
    }

    #[test]
    fn no_engine_is_reported_only_with_no_languages() {
        let status = status();
        assert!(status.engine == NO_ENGINE_ID || status.engine == WINDOWS_ENGINE_ID);
        if status.engine == NO_ENGINE_ID {
            assert!(status.langs.is_empty());
        } else {
            assert!(!status.langs.is_empty());
        }
    }
}
