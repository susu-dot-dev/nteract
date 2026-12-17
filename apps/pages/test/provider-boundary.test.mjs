/**
 * Ratchet: core files must not gain new references to `authsu` or
 * `PAGES_AUTHSU_`. The allow-list records today's counts; failing means a
 * new authsu reference was added to a core file, which the design forbids.
 *
 * `profiles.ts` must always be zero (the neutral port).
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const app = path.resolve(fileURLToPath(import.meta.url), "../..");

const SHIPPED_DIRECTORIES = ["worker", "viewer", "shared", "model", "sync", "authz"];
const isSource = (file) => /\.(mjs|js|jsx|ts|tsx)$/.test(file) && !/\.test\./.test(file);

function shippedFiles(root = app) {
  const top = readdirSync(root).filter(isSource);
  const nested = SHIPPED_DIRECTORIES.flatMap((dir) =>
    readdirSync(path.join(root, dir), { recursive: true })
      .filter(isSource)
      .map((file) => `${dir}/${file.split(path.sep).join("/")}`),
  );
  return [...top, ...nested];
}

/** Count lines (not occurrences) that mention authsu or PAGES_AUTHSU_. */
function countMatches(file) {
  const content = readFileSync(path.join(app, file), "utf8");
  return content.split("\n").filter((line) => /PAGES_AUTHSU_|authsu/i.test(line)).length;
}

/**
 * Allow-list: current counts per core file. These may only decrease.
 * Adding a new entry for a core file is forbidden; it ratchets down.
 */
const ALLOW_LIST = new Map([
  // The neutral port must have zero — permanently.
  ["worker/profiles.ts", 0],
  // Core surfaces: current counts after phase 3–5 work.
  ["worker/profile-pictures.ts", 0],
  ["worker/sharing.ts", 0],
  ["worker/page-host.ts", 0],
  ["worker/page-activity.ts", 0],
  // These still name the provider for legitimate integration reasons;
  // the counts must not rise.
  ["worker/browser-account.ts", 5],
  ["worker/gateway.ts", 14],
  ["worker/page-router.ts", 1],
]);

test("profiles.ts has zero authsu/PAGES_AUTHSU_ references (the neutral port)", () => {
  assert.equal(countMatches("worker/profiles.ts"), 0);
});

test("core files do not exceed the allowed authsu reference count (ratchet)", () => {
  const violations = [];
  for (const [file, allowed] of ALLOW_LIST) {
    const actual = countMatches(file);
    if (actual > allowed) {
      violations.push(`${file}: got ${actual}, allowed ${allowed}`);
    }
  }
  assert.deepEqual(violations, [], "Some core files gained new authsu references");
});

test("the ratchet covers a meaningful set of files", () => {
  const files = shippedFiles();
  for (const key of ALLOW_LIST.keys()) {
    assert.ok(files.includes(key), `${key} not in shipped files — update the allow-list`);
  }
});
