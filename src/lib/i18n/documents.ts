export const enDocuments = {
  // Documents — the page photos attached to a note (Batch 6). Plain words only:
  // no "OCR", no "engine", no "Tesseract". What the app can do is described,
  // and what it cannot do is said plainly rather than hidden.
  "doc.pages": "Pages",
  "doc.pagesHint":
    "Add photos of the paper pages of this note. They are kept in order, they count against the same photo space as the rest of your gallery, and they are not straightened, cropped or read as a PDF. The words on them are read on this computer only, so a search finds a word that appears nowhere but on the page; nothing is uploaded. Reading uses this device's own text reader, so it works offline and adds no download; a device without one simply stores the photos.",
  "doc.noPages": "No pages yet — add photos of the paper pages.",
  "doc.pageCount": "{count} pages",
  "doc.addPages": "Add pages",
  "doc.addingPages": "Adding…",
  "doc.budget": "{used} of {limit} used for photos and pages",
  "doc.budgetFull":
    "The photo library has reached {limit}. Free some photos before adding more pages.",
  "doc.noReader":
    "This device has no text reader, so the words on the page cannot be read here. Your photos are stored and unaffected.",
  "doc.readPages": "Read page text",
  "doc.reading": "Reading…",
  "doc.pagesRead": "Text read from {pages} pages",
  "doc.blankPages": "{count} pages had no words",
  "doc.noTextYet": "No text has been read from this note's pages yet.",
  "doc.showText": "Show the text",
  "doc.hideText": "Hide the text",
  "doc.readFailed": "The text reader stopped — {detail}",
  "doc.pageN": "Page {page}",
  "doc.redact": "Redact a page",
  "doc.redactTitle": "Black out part of a page",
  "doc.redactHint":
    "Drag a box over anything that must not be shared, then save. The saved page is a new image with those pixels replaced — not a box drawn over the old one — and it takes this page's place, while the original photo leaves the library. Only PNG pages can be blacked out in this build, so a JPEG page is refused rather than saved unredacted.",
  "doc.redactPage": "The page being blacked out",
  "doc.redactPngOnly":
    "This page is a {ext} image, and only PNG pages can be blacked out in this build.",
  "doc.redactClear": "Clear the boxes",
  "doc.redactSave": "Save the blacked-out page",
  "doc.redactSaving": "Saving…",
  "doc.redactFailed": "The page could not be saved — {detail}",
};

/**
 * Burmese. The wording follows the app's own register: "text reader" is
 * rendered as a thing you install, and the promise about this computer only is
 * kept word for word.
 */
