import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const stylesDir = dirname(fileURLToPath(import.meta.url));
const repoDir = dirname(dirname(stylesDir));

test("tokens.css anchors the brand purple sampled from the logo", () => {
  const css = readFileSync(join(stylesDir, "tokens.css"), "utf8");
  assert.match(css, /--color-brand:\s*#310096\b/i);
  // The accent is a text colour as well as a fill (contrast.test.ts), so it is
  // tuned lighter than the logo-adjacent #794dff to clear 4.5:1 on dark.
  assert.match(css, /--color-accent:\s*#a182ff\b/i);
});

test("tokens.css defines the figure class for tabular numerals", () => {
  const css = readFileSync(join(stylesDir, "tokens.css"), "utf8");
  assert.match(css, /\.figure\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
});

test("browser theme colors mirror the light and dark surface tokens", () => {
  const css = readFileSync(join(stylesDir, "tokens.css"), "utf8");
  const html = readFileSync(join(repoDir, "index.html"), "utf8");
  const darkRoot = css.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
  const lightRoot =
    css.match(/\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
  const token = (block: string): string =>
    block.match(/--color-surface:\s*(#[0-9a-f]{6})\b/i)?.[1]?.toLowerCase() ??
    "";
  const themeColor = (scheme: "dark" | "light"): string =>
    html
      .match(
        new RegExp(
          `<meta\\s+name="theme-color"\\s+content="(#[0-9a-f]{6})"\\s+media="\\(prefers-color-scheme: ${scheme}\\)"`,
          "i",
        ),
      )?.[1]
      ?.toLowerCase() ?? "";

  assert.notEqual(token(darkRoot), "", "dark surface token is missing");
  assert.notEqual(token(lightRoot), "", "light surface token is missing");
  assert.equal(themeColor("dark"), token(darkRoot));
  assert.equal(themeColor("light"), token(lightRoot));
});
