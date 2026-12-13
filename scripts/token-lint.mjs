#!/usr/bin/env node
/**
 * Token lint: fails the build when hex colors,
 * rgb()/hsl() literals or hardcoded px values appear in `src/` or in
 * `index.html`, outside the files `EXEMPT_FILES` names. Design values belong
 * in tokens only.
 */
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

// `index.html` is scanned too: it sat outside the lint while its own docstring
// claimed "anywhere", and two hex values hid there (review #31).
const SCAN_ROOTS = ["src", "index.html"];
// tokens.css holds the design values; tokens.test.ts asserts on those
// exact values — both belong to the token domain.
// index.html is exempt by decision: `<meta name="theme-color">` takes a literal
// colour, because the browser reads it before any stylesheet and it cannot hold
// a `var()`. Those two values mirror the light and dark surfaces in tokens.css.
const EXEMPT_FILES = new Set([
  "src/styles/tokens.css",
  "src/styles/tokens.test.ts",
  "index.html",
]);
const EXTENSIONS = new Set([".css", ".html", ".ts", ".tsx"]);

const RULES = [
  { name: "hex color", pattern: /#[0-9a-fA-F]{3,8}\b/ },
  { name: "rgb()/hsl() color", pattern: /\b(?:rgba?|hsla?)\s*\(/i },
  { name: "hardcoded px value", pattern: /\b\d+(?:\.\d+)?px\b/i },
];

function collectFiles(dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(path, files);
    } else if (EXTENSIONS.has(extname(entry.name))) {
      files.push(path);
    }
  }
  return files;
}

const violations = [];
// A root may be a directory or one file (`index.html`).
const scanned = SCAN_ROOTS.flatMap((root) =>
  EXTENSIONS.has(extname(root)) ? [root] : collectFiles(root),
);

for (const file of scanned) {
  const normalized = file.replaceAll("\\", "/");
  if (EXEMPT_FILES.has(normalized)) continue;
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    for (const rule of RULES) {
      if (rule.pattern.test(line)) {
        const snippet = line.trim().slice(0, 120);
        violations.push(`${normalized}:${index + 1} [${rule.name}] ${snippet}`);
      }
    }
  }
}

if (violations.length > 0) {
  console.error(
    `token-lint: FAILED — ${violations.length} violation(s) outside the exempt token files:`,
  );
  for (const violation of violations) {
    console.error(`  ${violation}`);
  }
  process.exit(1);
}

console.log(`token-lint: OK — ${scanned.length} file(s) scanned`);
