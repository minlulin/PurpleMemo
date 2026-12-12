// Voice notes: the format rules, the one budget that covers clips too, and the
// two surfaces that must not mistake a clip for a picture.
//
// The selection tests run against a real SQLite fixture rather than a recorded
// query, because "the audio rows are the audio ones, in attach order" is a
// property of the SQL — a recorded string would only agree with itself.

import { strict as assert } from "node:assert";
import { existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import type { DataDriver, Queryable } from "../data/driver.ts";
import {
  AUDIO_EXTENSIONS,
  audioExtSqlList,
  audioMimeType,
  extForAudioMime,
  isAudioExt,
  noteClipsSql,
  pickRecorderFormat,
  RECORDER_FORMATS,
} from "./audio.ts";
import { createDocumentsRepo, PHOTO_BUDGET_BYTES } from "./documents.ts";

const SQLITE_FIXTURE = `
CREATE TABLE photos (
  id INTEGER PRIMARY KEY,
  rel_path TEXT NOT NULL UNIQUE,
  ext TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE photo_refs (
  id INTEGER PRIMARY KEY,
  photo_id INTEGER NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id INTEGER NOT NULL,
  UNIQUE (photo_id, entity_type, entity_id)
);
`;

function fixtureDriver(): DataDriver & { db: DatabaseSync } {
  const db = new DatabaseSync(":memory:");
  db.exec(SQLITE_FIXTURE);
  return {
    db,
    async query<T = Queryable>(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...(params as never[])) as T[];
    },
    async readPhoto() {
      return new Uint8Array();
    },
  } as unknown as DataDriver & { db: DatabaseSync };
}

function addPhoto(
  db: DatabaseSync,
  id: number,
  ext: string,
  size: number,
): void {
  db.prepare(
    "INSERT INTO photos (id, rel_path, ext, size_bytes, created_at) VALUES (?, ?, ?, ?, '2026-12-08')",
  ).run(id, `photos/2026/12/${String(id).padStart(64, "0")}.${ext}`, ext, size);
}

function attach(
  db: DatabaseSync,
  refId: number,
  photoId: number,
  noteId: number,
): void {
  db.prepare(
    "INSERT INTO photo_refs (id, photo_id, entity_type, entity_id) VALUES (?, ?, 'note', ?)",
  ).run(refId, photoId, noteId);
}

test("an audio extension is a clip; an image extension is not", () => {
  for (const ext of AUDIO_EXTENSIONS) {
    assert.equal(isAudioExt(ext), true, ext);
    assert.equal(isAudioExt(ext.toUpperCase()), true, "case never matters");
  }
  for (const ext of ["png", "jpg", "jpeg", "webp", "heic", "gif", ""]) {
    assert.equal(isAudioExt(ext), false, ext);
  }
});

test("every extension has a playable type and a length that names itself", () => {
  const types = new Map<string, string>();
  for (const ext of AUDIO_EXTENSIONS) {
    const type = audioMimeType(ext);
    assert.ok(type.startsWith("audio/"), `${ext} -> ${type}`);
    // The round trip is the contract: what the recorder said is what plays.
    const back = extForAudioMime(type);
    assert.ok(back !== null, `${type} must map back to an extension`);
    assert.equal(audioMimeType(back), type, "the mapping is consistent");
    types.set(back, type);
  }
  // A type nothing records is not guessed at.
  assert.equal(extForAudioMime("video/mp4"), null);
  assert.equal(extForAudioMime(""), null);
});

test("a recorder format is chosen from what the browser actually supports", () => {
  // The best supported format wins.
  assert.deepEqual(
    pickRecorderFormat((mime) => mime.startsWith("audio/webm")),
    { mime: "audio/webm;codecs=opus", ext: "webm" },
  );
  // Nothing supported is `null`, not "use the default": a container nobody can
  // name would be stored with an extension that lies about its bytes.
  assert.equal(
    pickRecorderFormat(() => false),
    null,
  );
  // And the list itself is ordered, audio containers only.
  assert.ok(RECORDER_FORMATS.length > 0);
  for (const format of RECORDER_FORMATS) {
    assert.ok(isAudioExt(format.ext), format.ext);
    assert.equal(extForAudioMime(format.mime), format.ext, format.mime);
  }
});

test("the SQL list quotes every extension and nothing else", () => {
  const list = audioExtSqlList();
  assert.equal(list.split(", ").length, AUDIO_EXTENSIONS.length);
  for (const ext of AUDIO_EXTENSIONS) assert.ok(list.includes(`'${ext}'`), ext);
  assert.ok(!list.includes("jpg"));
});

test("a voice note counts against the same 112 MiB as photos and pages", async () => {
  const driver = fixtureDriver();
  addPhoto(driver.db, 1, "png", 4 * 1024 * 1024); // a page
  addPhoto(driver.db, 2, "m4a", 6 * 1024 * 1024); // a clip
  addPhoto(driver.db, 3, "webm", 2 * 1024 * 1024); // a clip from the desk
  const budget = await createDocumentsRepo(driver).budget();
  assert.equal(
    budget.usedBytes,
    12 * 1024 * 1024,
    "the clip's bytes are in the one budget, not a second one",
  );
  assert.equal(budget.limitBytes, PHOTO_BUDGET_BYTES);
  assert.equal(budget.remainingBytes, PHOTO_BUDGET_BYTES - 12 * 1024 * 1024);
});

test("a note's clips come back as clips, in the order they were recorded", async () => {
  const driver = fixtureDriver();
  addPhoto(driver.db, 1, "png", 10); // the note's page
  addPhoto(driver.db, 2, "m4a", 20);
  addPhoto(driver.db, 3, "webm", 30);
  attach(driver.db, 1, 1, 9); // page attached first
  attach(driver.db, 2, 3, 9); // then the webm clip
  attach(driver.db, 3, 2, 9); // then the m4a clip
  attach(driver.db, 4, 2, 10); // another note's clip
  const rows = await driver.query<{ photo_id: number; ext: string }>(
    noteClipsSql(),
    [9],
  );
  assert.deepEqual(
    rows.map((row) => [Number(row.photo_id), row.ext]),
    [
      [3, "webm"],
      [2, "m4a"],
    ],
    "only this note's audio, in attach order",
  );
});

test("a page list never shows a clip as a page", async () => {
  const driver = fixtureDriver();
  addPhoto(driver.db, 1, "png", 10);
  addPhoto(driver.db, 2, "m4a", 20);
  attach(driver.db, 1, 1, 4);
  attach(driver.db, 2, 2, 4);
  const pages = await createDocumentsRepo(driver).listPages(4);
  assert.deepEqual(pages, [1], "the clip is an attachment, not page 2");
});

test("a clip is saved through the gallery and linked to its note", async () => {
  const calls: string[] = [];
  const driver = {} as DataDriver;
  const gallery = {
    savePhoto: async (input: { bytes: Uint8Array; ext: string }) => {
      calls.push(`save:${input.ext}:${input.bytes.length}`);
      return 41;
    },
    addRef: async (photoId: number, entityType: string, entityId: number) => {
      calls.push(`ref:${photoId}:${entityType}:${entityId}`);
    },
    deletePhoto: async (id: number) => {
      calls.push(`delete:${id}`);
    },
  };
  // The repo's own contract is the call sequence, so the shape is checked here
  // rather than pretending the SQLite fixture has a gallery in it.
  const { createAudioRepo } = await import("./audio.ts");
  const repo = createAudioRepo(
    driver,
    gallery as unknown as Parameters<typeof createAudioRepo>[1],
  );
  await repo.saveNoteClip(7, new Uint8Array([1, 2, 3]), "M4A");
  assert.deepEqual(calls, ["save:m4a:3", "ref:41:note:7"]);

  await repo.deleteClip({
    photoId: 41,
    relPath: "photos/2026/12/x.m4a",
    ext: "m4a",
    sizeBytes: 3,
    createdAt: "2026-12-08",
  });
  assert.deepEqual(calls.at(-1), "delete:41", "one delete path, the gallery's");
});

test("a non-audio extension is refused before anything is written", async () => {
  const calls: string[] = [];
  const { createAudioRepo } = await import("./audio.ts");
  const repo = createAudioRepo(
    {} as DataDriver,
    {
      savePhoto: async () => {
        calls.push("save");
        return 1;
      },
      addRef: async () => {
        calls.push("ref");
      },
      deletePhoto: async () => {
        calls.push("delete");
      },
    } as unknown as Parameters<typeof createAudioRepo>[1],
  );
  await assert.rejects(
    () => repo.saveNoteClip(7, new Uint8Array([1]), "jpg"),
    /not an audio format/,
  );
  assert.deepEqual(calls, [], "a refused clip writes nothing at all");
});

test("the phone declares the microphone, and its webview client asks for it", () => {
  // The recorder is the WebView's own getUserMedia, so the only thing standing
  // between the card and a working Record button on Android is the manifest
  // declaration: Tauri's generated chrome client already requests
  // RECORD_AUDIO at runtime for RESOURCE_AUDIO_CAPTURE, and Android refuses a
  // request for a permission the app never declared — which is exactly how the
  // "device did not allow the microphone" sentence used to appear every time.
  const manifest = readFileSync(
    new URL(
      "../../src-tauri/gen/android/app/src/main/AndroidManifest.xml",
      import.meta.url,
    ),
    "utf8",
  );
  assert.ok(
    manifest.includes('android:name="android.permission.RECORD_AUDIO"'),
    "the manifest must declare RECORD_AUDIO or every recording is refused",
  );
  assert.ok(
    manifest.includes(
      'android:name="android.permission.MODIFY_AUDIO_SETTINGS"',
    ),
    "the generated client asks for both in one batch; an undeclared one denies it whole",
  );

  // The generated client is produced by `tauri android init` and is not
  // committed, so a fresh clone does not have it: skip that half with a
  // line (the check-android-apk.mjs pattern) instead of failing ENOENT.
  // The manifest assertions above read a committed file and always run.
  const clientUrl = new URL(
    "../../src-tauri/gen/android/app/src/main/java/com/minlulin/purplememo/generated/RustWebChromeClient.kt",
    import.meta.url,
  );
  if (!existsSync(clientUrl)) {
    console.log(
      "audio.test: generated RustWebChromeClient.kt absent (fresh clone) — skipping the client assertions",
    );
    return;
  }
  const client = readFileSync(clientUrl, "utf8");
  assert.ok(client.includes("Manifest.permission.RECORD_AUDIO"));
  assert.ok(client.includes("PermissionRequest.RESOURCE_AUDIO_CAPTURE"));
  // And the client is what grants the page its audio capture: a client that
  // stopped granting would leave the manifest declaration unused.
  assert.ok(client.includes("request.grant(resources)"));
});
