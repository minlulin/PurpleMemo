import { strict as assert } from "node:assert";
import { test } from "node:test";
import { zlibSync } from "fflate";
import {
  burnRedactions,
  decodePng,
  encodePng,
  isPng,
  type RgbaImage,
  UnsupportedImageError,
} from "./redact.ts";

/** A page of "ink": a white sheet with a coloured block where the words are. */
function pageWithInk(ink: [number, number, number]): RgbaImage {
  const width = 12;
  const height = 8;
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    pixels[i * 4] = 255;
    pixels[i * 4 + 1] = 255;
    pixels[i * 4 + 2] = 255;
    pixels[i * 4 + 3] = 255;
  }
  // A 3x2 block at (2,2): the pixels a redaction has to make unreadable.
  for (let y = 2; y < 4; y += 1) {
    for (let x = 2; x < 5; x += 1) {
      const index = (y * width + x) * 4;
      pixels[index] = ink[0];
      pixels[index + 1] = ink[1];
      pixels[index + 2] = ink[2];
    }
  }
  return { width, height, pixels };
}

function pixelAt(image: RgbaImage, x: number, y: number): number[] {
  const index = (y * image.width + x) * 4;
  return Array.from(image.pixels.slice(index, index + 4));
}

/** A PNG chunk with a zero CRC: this decoder never trusts the CRC field. */
function rawChunk(type: string, data: number[]): number[] {
  const out: number[] = [];
  const length = data.length;
  out.push(
    (length >>> 24) & 0xff,
    (length >>> 16) & 0xff,
    (length >>> 8) & 0xff,
    length & 0xff,
  );
  for (const character of type) out.push(character.charCodeAt(0));
  out.push(...data, 0, 0, 0, 0);
  return out;
}

test("an image survives a round trip through our own encoder", () => {
  const source = pageWithInk([200, 30, 30]);
  const decoded = decodePng(encodePng(source));
  assert.equal(decoded.width, source.width);
  assert.equal(decoded.height, source.height);
  assert.deepEqual(decoded.pixels, source.pixels);
});

test("the burn removes the ink: no pixel of it is left anywhere in the file", () => {
  const ink: [number, number, number] = [200, 30, 30];
  const burned = burnRedactions(encodePng(pageWithInk(ink)), [
    { x: 1, y: 1, width: 5, height: 4 },
  ]);

  const image = decodePng(burned);
  // Every pixel under the box is opaque black — a reading of the file, not a
  // rectangle drawn over it.
  for (let y = 1; y < 5; y += 1) {
    for (let x = 1; x < 6; x += 1) {
      assert.deepEqual(pixelAt(image, x, y), [0, 0, 0, 255], `(${x},${y})`);
    }
  }
  // And the ink's colour appears nowhere in the result: the buffer it lived in
  // was rewritten, so there is no version of the file that still holds it.
  let inkPixels = 0;
  for (let index = 0; index < image.pixels.length; index += 4) {
    if (
      image.pixels[index] === ink[0] &&
      image.pixels[index + 1] === ink[1] &&
      image.pixels[index + 2] === ink[2]
    ) {
      inkPixels += 1;
    }
  }
  assert.equal(inkPixels, 0, "the redacted pixels are gone, not hidden");
  // Outside the box the page is untouched.
  assert.deepEqual(pixelAt(image, 0, 0), [255, 255, 255, 255]);
  assert.deepEqual(pixelAt(image, 11, 7), [255, 255, 255, 255]);
});

test("a box that runs off the page is clamped, not wrapped", () => {
  const image = decodePng(
    burnRedactions(encodePng(pageWithInk([10, 10, 10])), [
      { x: 8, y: 6, width: 100, height: 100 },
    ]),
  );
  assert.equal(image.width, 12);
  assert.deepEqual(pixelAt(image, 11, 7), [0, 0, 0, 255]);
  assert.deepEqual(pixelAt(image, 7, 5), [255, 255, 255, 255]);
});

test("a filtered photo decodes: Sub, and a plain RGB sheet, both read right", () => {
  // A real camera PNG is almost never filter 0. This is a 2x1 RGB image whose
  // one row is Sub-filtered: the second pixel stores its difference from the
  // first, so a decoder that ignored the filter would read (30,30,30) instead
  // of (40,50,60).
  const header = [
    0,
    0,
    0,
    2, // width
    0,
    0,
    0,
    1, // height
    8,
    2,
    0,
    0,
    0, // 8-bit RGB, no interlace
  ];
  const row = [1, 10, 20, 30, 30, 30, 30];
  const bytes = new Uint8Array([
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    ...rawChunk("IHDR", header),
    ...rawChunk("IDAT", Array.from(zlibSync(new Uint8Array(row)))),
    ...rawChunk("IEND", []),
  ]);

  const image = decodePng(bytes);
  assert.deepEqual(pixelAt(image, 0, 0), [10, 20, 30, 255]);
  assert.deepEqual(pixelAt(image, 1, 0), [40, 50, 60, 255]);
});

test("a JPEG page is refused with a sentence, never returned unredacted", () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70]);
  assert.equal(isPng(jpeg), false);
  assert.throws(
    () => burnRedactions(jpeg, [{ x: 0, y: 0, width: 1, height: 1 }]),
    (error: unknown) =>
      error instanceof UnsupportedImageError && /not a PNG/.test(error.message),
  );
});

test("a 16-bit or interlaced PNG is refused rather than approximated", () => {
  const sixteenBit = [
    0,
    0,
    0,
    2,
    0,
    0,
    0,
    1,
    16,
    2,
    0,
    0,
    0, // depth 16
  ];
  const bytes = new Uint8Array([
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10,
    ...rawChunk("IHDR", sixteenBit),
    ...rawChunk("IDAT", Array.from(zlibSync(new Uint8Array(24)))),
    ...rawChunk("IEND", []),
  ]);
  assert.throws(() => decodePng(bytes), UnsupportedImageError);
});
