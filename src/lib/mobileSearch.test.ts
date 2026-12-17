import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { DataDriver } from "../data/driver.ts";
import {
  isMobileSearchType,
  MOBILE_SEARCH_TYPES,
  mobileSearch,
} from "./mobileSearch.ts";

/** A driver that records every statement and answers "no rows". */
function recordingDriver(): DataDriver & { statements: string[] } {
  const statements: string[] = [];
  const driver: DataDriver & { statements: string[] } = {
    statements,
    async query<T>(sql: string) {
      statements.push(sql);
      return [] as T[];
    },
    async execute(sql: string) {
      statements.push(sql);
      return { rowsAffected: 0, lastInsertRowid: 0 };
    },
    async batch(batch) {
      for (const statement of batch) statements.push(statement.sql);
    },
    async begin() {},
    async commit() {},
    async rollback() {},
    async resetTxn() {},
    async savePhoto() {
      return "";
    },
    async readPhoto() {
      return new Uint8Array();
    },
    async readPhotoThumb() {
      return new Uint8Array();
    },
    async savePhotoThumb() {
      return "";
    },
    async deletePhoto() {},
    async saveDbKeyFile() {},
    async saveBackupFile() {},
    async saveExportFile() {},
    async safetyBackupCopy() {
      return "";
    },
  };
  return driver;
}

test("mobileSearch: queries notes, tasks, jobs, loans and shopping items only", async () => {
  const driver = recordingDriver();
  const groups = await mobileSearch(driver, "market");

  for (const group of groups) {
    assert.ok(isMobileSearchType(group.type), `${group.type} is not mobile`);
  }
  const sql = driver.statements.join("\n");
  // Every allowlisted entity was queried, so the assertions below are not
  // passing merely because nothing ran.
  for (const included of [
    "FROM notes",
    "FROM tasks",
    "FROM jobs",
    "FROM loans",
    "FROM shopping_items",
  ]) {
    assert.ok(sql.includes(included), `${included} is searched on the phone`);
  }
  for (const excluded of [
    "journal_entries",
    "contacts",
    "memories",
    "photos",
    "payables",
    "vault_items",
    "settings",
  ]) {
    assert.ok(
      !sql.includes(excluded),
      `${excluded} must not be queried on the phone — a filter after the query would still have shipped the rows`,
    );
  }
});

test("mobileSearch: the caller cannot widen the allowlist", async () => {
  const driver = recordingDriver();
  await mobileSearch(driver, "market", {
    types: ["journal", "contact", "memory", "payable", "vault_item"],
  });
  assert.deepEqual(
    driver.statements,
    [],
    "a desktop-only type searches nothing rather than falling back to every type",
  );
});

test("mobileSearch: a caller may narrow the allowlist to one mobile type", async () => {
  const driver = recordingDriver();
  await mobileSearch(driver, "market", { types: ["note"] });
  const sql = driver.statements.join("\n");
  assert.ok(sql.includes("FROM notes"), "notes are searched");
  assert.ok(!sql.includes("FROM tasks"), "tasks were not asked for");
});

test("isMobileSearchType: the widened allowlist includes jobs, loans and shopping items", () => {
  for (const type of ["note", "task", "job", "loan", "shopping_item"]) {
    assert.equal(isMobileSearchType(type), true, `${type} is searchable`);
  }
  for (const type of [
    "journal",
    "contact",
    "memory",
    "payable",
    "vault",
    "vault_item",
  ]) {
    assert.equal(isMobileSearchType(type), false, `${type} is not mobile`);
  }
});

test("the mobile allowlist never includes contacts, journal, memories or the vault", () => {
  const allow = MOBILE_SEARCH_TYPES as readonly string[];
  for (const type of [
    "contact",
    "journal",
    "memory",
    "vault",
    "vault_item",
    "payable",
  ]) {
    assert.equal(allow.includes(type), false, `${type} stays off the phone`);
  }
});
