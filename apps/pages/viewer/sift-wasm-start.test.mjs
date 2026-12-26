import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { loadTableFile, setWasmUrl } from "@nteract/sift";
import { tableFromArrays, tableToIPC } from "apache-arrow";
import { startSiftWasm } from "./sift-dataset.ts";

const require = createRequire(import.meta.url);
const url = `data:application/wasm;base64,${readFileSync(require.resolve("@nteract/sift/sift.wasm")).toString("base64")}`;

test("a table and a chart that start together share one live Sift instance", async (t) => {
  // Sift measures text for column widths; Node has no canvas.
  globalThis.OffscreenCanvas = class {
    getContext() {
      return { font: "", measureText: (text) => ({ width: text.length * 8 }) };
    }
  };
  t.after(() => delete globalThis.OffscreenCanvas);
  setWasmUrl(url);
  const instantiate = t.mock.method(WebAssembly, "instantiate");
  const bytes = tableToIPC(tableFromArrays({ n: Int32Array.from([1, 2, 3]) }), "stream");

  // A failed start doesn't stick.
  await assert.rejects(startSiftWasm("data:application/wasm;base64,AAAA"));
  instantiate.mock.resetCalls();

  const [table] = await Promise.all([
    startSiftWasm(url).then(() => loadTableFile(bytes)),
    startSiftWasm(url),
  ]);
  assert.equal(instantiate.mock.callCount(), 1);
  assert.equal(table.rowCount, 3);
  table.recomputeSummaries();
  table.dispose();
});
