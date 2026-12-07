// Burning a black box over part of a page, before it leaves the app.
//
// "Redaction" here means one thing and only one: the pixels under the box are
// REPLACED, and the file that is written is a NEW PNG built from the modified
// pixels. Nothing is drawn on top of the original bytes, nothing keeps the
// original as a layer, and no metadata survives: the output is our own image,
// encoded from the buffer we just painted, so there is no version of the file
// in which the hidden words still exist.
//
// That rules out a canvas "overlay" save, which produces exactly the wrong
// thing — an opaque rectangle in front of readable pixels — and it is why this
// module encodes the file itself rather than handing it to a screen.
//
// PNG only, deliberately. Decoding a JPEG needs a real codec (quantization
// tables, huffman, chroma subsampling), and there is no such library in this
// build — so a JPEG page is refused with a sentence that says what to do
// instead of being silently returned unredacted, which is the one outcome that
// would be worse than refusing. Pages this app saves itself are PNG by default
// for exactly this reason.
//
// The encoder writes one filter type (None) and colour type 6 (RGBA): the
// output is bigger than it needs to be and completely predictable, and a
// redaction tool is the wrong place for a clever compressor.

import { unzlibSync, zlibSync } from "fflate";

/** An image as straight RGBA bytes, row-major, no padding. */
export interface RgbaImage {
  width: number;
  height: number;
  /** `width * height * 4` bytes: red, green, blue, alpha. */
  pixels: Uint8Array;
}

/** A rectangle to burn, in the image's own pixels. */
export interface RedactionBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The page is a format this build cannot rewrite honestly. */
export class UnsupportedImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedImageError";
  }
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** True when the bytes are a PNG, by its eight-byte signature. */
export function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_SIGNATURE.length) return false;
  return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);
}

// -- CRC32 ------------------------------------------------------------------
//
// PNG requires a CRC per chunk. Implemented here rather than imported: it is
// twenty lines and it is the only part of the format that is a pure function,
// so it needs no trust.

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeUint32(target: number[], value: number): void {
  target.push(
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  );
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) << 24) |
    ((bytes[offset + 1] ?? 0) << 16) |
    ((bytes[offset + 2] ?? 0) << 8) |
    (bytes[offset + 3] ?? 0)
  );
}

/**
 * A PNG's pixel dimensions, read from its header alone.
 *
 * The redaction screen needs the real size to turn what was dragged on a
 * preview into pixels, and decoding a phone-sized photo twice to learn a width
 * is work for nothing.
 */
export function pngSize(bytes: Uint8Array): { width: number; height: number } {
  if (!isPng(bytes) || bytes.length < 24) {
    throw new UnsupportedImageError("this page is not a PNG");
  }
  return {
    width: readUint32(bytes, PNG_SIGNATURE.length + 8),
    height: readUint32(bytes, PNG_SIGNATURE.length + 12),
  };
}

// -- Decode -----------------------------------------------------------------

/** Bytes per pixel for the colour types this build reads. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

/**
 * Decode a non-interlaced 8-bit PNG into RGBA.
 *
 * Refused rather than approximated: 16-bit depth, palette colour, and Adam7
 * interlacing (a palette needs a PLTE table; 16-bit needs a decision about
 * precision; interlacing reorders every row). A camera or a screenshot writes
 * none of them, and a redaction tool that guessed would be lying about which
 * pixels it painted.
 */
export function decodePng(bytes: Uint8Array): RgbaImage {
  if (!isPng(bytes)) {
    throw new UnsupportedImageError(
      "this page is not a PNG, so it cannot be redacted by this build",
    );
  }
  let offset = PNG_SIGNATURE.length;
  let width = 0;
  let height = 0;
  let colorType = -1;
  const idat: Uint8Array[] = [];
  while (offset + 8 <= bytes.length) {
    const length = readUint32(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    );
    const dataStart = offset + 8;
    const data = bytes.subarray(dataStart, dataStart + length);
    if (type === "IHDR") {
      width = readUint32(data, 0);
      height = readUint32(data, 4);
      const depth = data[8] ?? 0;
      colorType = data[9] ?? -1;
      const interlace = data[12] ?? 0;
      if (depth !== 8 || CHANNELS[colorType] === undefined) {
        throw new UnsupportedImageError(
          "this page is a PNG this build cannot rewrite (only 8-bit grey, grey+alpha, RGB and RGBA are supported)",
        );
      }
      if (interlace !== 0) {
        throw new UnsupportedImageError(
          "this page is an interlaced PNG, which this build does not rewrite",
        );
      }
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset = dataStart + length + 4;
  }
  if (width === 0 || height === 0 || colorType < 0) {
    throw new UnsupportedImageError("this PNG has no readable header");
  }

  const channels = CHANNELS[colorType] ?? 4;
  const total = idat.reduce((sum, chunk) => sum + chunk.length, 0);
  const joined = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of idat) {
    joined.set(chunk, cursor);
    cursor += chunk.length;
  }
  const raw = unzlibSync(joined);
  const stride = width * channels;
  const pixels = new Uint8Array(width * height * 4);
  const previous = new Uint8Array(stride);
  const current = new Uint8Array(stride);

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart] ?? 0;
    for (let i = 0; i < stride; i += 1) {
      const value = raw[rowStart + 1 + i] ?? 0;
      const left = i >= channels ? (current[i - channels] ?? 0) : 0;
      const up = previous[i] ?? 0;
      const upLeft = i >= channels ? (previous[i - channels] ?? 0) : 0;
      let decoded: number;
      switch (filter) {
        case 0:
          decoded = value;
          break;
        case 1:
          decoded = value + left;
          break;
        case 2:
          decoded = value + up;
          break;
        case 3:
          decoded = value + ((left + up) >> 1);
          break;
        case 4:
          decoded = value + paeth(left, up, upLeft);
          break;
        default:
          throw new UnsupportedImageError(
            `this PNG uses filter type ${filter}, which this build does not read`,
          );
      }
      current[i] = decoded & 0xff;
    }
    for (let x = 0; x < width; x += 1) {
      const source = x * channels;
      const target = (y * width + x) * 4;
      if (colorType === 0 || colorType === 4) {
        const grey = current[source] ?? 0;
        pixels[target] = grey;
        pixels[target + 1] = grey;
        pixels[target + 2] = grey;
        pixels[target + 3] =
          colorType === 4 ? (current[source + 1] ?? 255) : 255;
      } else {
        pixels[target] = current[source] ?? 0;
        pixels[target + 1] = current[source + 1] ?? 0;
        pixels[target + 2] = current[source + 2] ?? 0;
        pixels[target + 3] =
          colorType === 6 ? (current[source + 3] ?? 255) : 255;
      }
    }
    previous.set(current);
  }
  return { width, height, pixels };
}

/** The PNG Paeth predictor. */
function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// -- Encode -----------------------------------------------------------------

function chunk(type: string, data: Uint8Array): Uint8Array {
  const body: number[] = [];
  for (let i = 0; i < type.length; i += 1) body.push(type.charCodeAt(i));
  for (const byte of data) body.push(byte);
  const typed = new Uint8Array(body);
  const out: number[] = [];
  writeUint32(out, data.length);
  for (const byte of typed) out.push(byte);
  writeUint32(out, crc32(typed));
  return new Uint8Array(out);
}

/**
 * Encode RGBA as a fresh PNG (colour type 6, filter None, no ancillary chunks).
 *
 * Nothing of the input image's container survives — no palette, no metadata,
 * no text chunk — which is the property that makes the burn real: the only
 * thing carried over is the pixels we chose to keep.
 */
export function encodePng(image: RgbaImage): Uint8Array {
  const { width, height, pixels } = image;
  const stride = width * 4;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    raw.set(
      pixels.subarray(y * stride, (y + 1) * stride),
      y * (stride + 1) + 1,
    );
  }
  const header = new Uint8Array(13);
  header[0] = (width >>> 24) & 0xff;
  header[1] = (width >>> 16) & 0xff;
  header[2] = (width >>> 8) & 0xff;
  header[3] = width & 0xff;
  header[4] = (height >>> 24) & 0xff;
  header[5] = (height >>> 16) & 0xff;
  header[6] = (height >>> 8) & 0xff;
  header[7] = height & 0xff;
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  header[10] = 0; // deflate
  header[11] = 0; // adaptive filtering
  header[12] = 0; // no interlace

  const parts = [
    new Uint8Array(PNG_SIGNATURE),
    chunk("IHDR", header),
    chunk("IDAT", zlibSync(raw)),
    chunk("IEND", new Uint8Array()),
  ];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

// -- Burn -------------------------------------------------------------------

/**
 * Paint every box solid black and return a NEW PNG of the result.
 *
 * The boxes are clamped to the image, so a drag that ran off the page cannot
 * throw or wrap. A zero-area box is skipped rather than ignored silently at
 * the pixel loop. Alpha is forced to 255: a semi-transparent black over the
 * words is a film, not a redaction.
 */
export function burnRedactions(
  bytes: Uint8Array,
  boxes: RedactionBox[],
): Uint8Array {
  const image = decodePng(bytes);
  const { width, height, pixels } = image;
  for (const box of boxes) {
    const left = Math.max(0, Math.floor(box.x));
    const top = Math.max(0, Math.floor(box.y));
    const right = Math.min(width, Math.ceil(box.x + box.width));
    const bottom = Math.min(height, Math.ceil(box.y + box.height));
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const index = (y * width + x) * 4;
        pixels[index] = 0;
        pixels[index + 1] = 0;
        pixels[index + 2] = 0;
        pixels[index + 3] = 255;
      }
    }
  }
  return encodePng(image);
}
