import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Native confirm()/alert() popups are unstyled, can be suppressed by the
// browser, and block the barcode scanner. Use ConfirmDialog / in-app UI.
const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceDirs = ["app", "components", "lib", "hooks"];
const SOURCE_EXT = /\.(ts|tsx|js|jsx)$/;
// Matches confirm(...) / alert(...) and window.confirm / window.alert calls,
// but not method calls such as confirm.ask(...) or useConfirm(...).
const NATIVE_DIALOG = /(?:(?<![\w$.])|\bwindow\.)(?:confirm|alert)\s*\(/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" || entry.name.startsWith(".") ? [] : sourceFiles(full);
    return SOURCE_EXT.test(entry.name) ? [full] : [];
  });
}

// Drop comments so explanatory text such as "replaces window.confirm()" is not flagged.
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => (line.trimStart().startsWith("//") ? "" : line))
    .join("\n");
}

test("no native confirm or alert popups remain in frontend source", () => {
  const offenders: string[] = [];
  for (const d of sourceDirs) {
    for (const file of sourceFiles(join(frontendRoot, d))) {
      const lines = codeOnly(readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, i) => {
        if (NATIVE_DIALOG.test(line)) offenders.push(`${relative(frontendRoot, file)}:${i + 1}: ${line.trim()}`);
      });
    }
  }
  assert.deepEqual(offenders, []);
});
