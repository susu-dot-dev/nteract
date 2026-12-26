// @ts-check
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// viewer/sift-table.tsx imports `pages-sift-assets` for two build-time values:
// Sift's compiled stylesheet as text, and the URL of its WASM. The table chunk
// loads only when a Page shows a Parquet dataframe, and adds the stylesheet then as
// a <style> element. app.css never carries Sift's rules, and the build's
// chunk-CSS check never sees them. Every Sift rule is keyed on .sift-root.
// viewer/module-parquet.ts imports `pages-sift-wasm-url` for the URL of Sift's
// WASM alone, so the headless Parquet decoder carries no stylesheet.
// viewer/module-csv.ts imports `pages-sift-csv-assets` for the URL of
// @nteract/sift-csv's WASM alone, so the CSV chunk carries no stylesheet.
export const SIFT_ASSETS_MODULE = "pages-sift-assets";
export const SIFT_WASM_URL_MODULE = "pages-sift-wasm-url";
export const SIFT_CSV_ASSETS_MODULE = "pages-sift-csv-assets";
export const SIFT_WASM_URL = "/sift.wasm";
export const SIFT_CSV_WASM_URL = "/sift-csv.wasm";

/** The published Sift WASM, copied by scripts/build.mjs as a hashed asset.
 * @param {string} app
 */
export const siftWasmPath = (app) =>
  createRequire(path.join(app, "package.json")).resolve("@nteract/sift/sift.wasm");

/** The published Sift CSV WASM, copied the same way.
 * @param {string} app
 */
export const siftCsvWasmPath = (app) =>
  createRequire(path.join(app, "package.json")).resolve("@nteract/sift-csv/wasm");

/** @param {string} app
 * @returns {import("esbuild").Plugin} */
export function browserSiftPlugin(app, wasmUrl = SIFT_WASM_URL, csvWasmUrl = SIFT_CSV_WASM_URL) {
  const require = createRequire(path.join(app, "package.json"));
  return {
    name: "pages-sift-assets",
    setup(b) {
      // @nteract/sift-csv 0.3.1's one entry (lib/index.js) dynamically imports
      // node:fs/promises to read its WASM from a file: URL under Node, which
      // esbuild can't resolve for the browser and would otherwise emit as a
      // separate stub chunk. Inline the throwing stub so no extra chunk or
      // _headers rule is spent. Remove once the package's browser entry stops
      // importing node:fs/promises.
      b.onLoad({ filter: /[\\/]@nteract[\\/]sift-csv[\\/]lib[\\/]index\.js$/ }, (args) => {
        const source = readFileSync(args.path, "utf8");
        const replaced = source.replace(
          /await import\(["']node:fs\/promises["']\)/g,
          '({ async readFile() { throw Error("The CSV parser reads its WASM by URL in a browser."); } })',
        );
        if (replaced === source) return;
        return { contents: replaced, loader: "js", resolveDir: path.dirname(args.path) };
      });
      b.onResolve({ filter: /^node:fs\/promises$/ }, (args) =>
        /[\\/]@nteract[\\/]sift-csv[\\/]/.test(args.importer)
          ? { path: "node-fs-promises", namespace: "sift-assets" }
          : undefined,
      );
      b.onLoad({ filter: /^node-fs-promises$/, namespace: "sift-assets" }, () => ({
        contents:
          'export async function readFile() { throw Error("The CSV parser reads its WASM by URL in a browser."); }',
        loader: "js",
      }));
      b.onResolve({ filter: /^pages-sift-wasm-url$/ }, () => ({
        path: SIFT_WASM_URL_MODULE,
        namespace: "sift-assets",
      }));
      b.onLoad({ filter: /^pages-sift-wasm-url$/, namespace: "sift-assets" }, () => ({
        contents: `export const SIFT_WASM_URL = ${JSON.stringify(wasmUrl)};`,
        loader: "js",
      }));
      b.onResolve({ filter: /^pages-sift-csv-assets$/ }, () => ({
        path: SIFT_CSV_ASSETS_MODULE,
        namespace: "sift-assets",
      }));
      b.onLoad({ filter: /^pages-sift-csv-assets$/, namespace: "sift-assets" }, () => ({
        contents: `export const SIFT_CSV_WASM_URL = ${JSON.stringify(csvWasmUrl)};`,
        loader: "js",
      }));
      b.onResolve({ filter: /^pages-sift-assets$/ }, () => ({
        path: SIFT_ASSETS_MODULE,
        namespace: "sift-assets",
      }));
      b.onLoad({ filter: /.*/, namespace: "sift-assets" }, () => ({
        contents: [
          `export const SIFT_CSS = ${JSON.stringify(
            readFileSync(require.resolve("@nteract/sift/style.css"), "utf8"),
          )};`,
          `export const SIFT_WASM_URL = ${JSON.stringify(wasmUrl)};`,
        ].join("\n"),
        loader: "js",
      }));
    },
  };
}
