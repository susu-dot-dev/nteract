// @ts-check
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

// Rewrites named value imports from the `lucide-react` barrel into two virtual
// barrels:
//   - `pages-lucide:shell`: icons statically reachable from `viewer/main.tsx`
//   - `pages-lucide:deferred`: all other icons (editor and lazy routes only)
//
// Without this, esbuild merges every icon used by both the shell and the editor
// into one shared chunk on the critical path. Splitting into two barrels keeps
// editor-only icons off the critical path without creating dozens of tiny
// per-icon chunks that would exhaust Cloudflare's 100-rule `_headers` limit.

const EXPORT_LINE = /^export \{([^}]+)\} from '(\.\/icons\/[^']+\.mjs)';$/gm;
const DEFAULT_AS = /^default as (\w+)$/;
const LUCIDE_IMPORT = /^import\s*\{([^}]+)\}\s*from\s*["']lucide-react["']\s*;?/gm;
const STATIC_IMPORT = /(?:^|\n)\s*import\s+(?!type\b)(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/g;
const SOURCE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const SHELL_BARREL = "pages-lucide:shell";
const DEFERRED_BARREL = "pages-lucide:deferred";

/**
 * Parse lucide-react's barrel into a map of exported icon name -> absolute file path.
 * @param {string} entryPath
 * @returns {Map<string, string>}
 */
export function loadLucideIconMap(entryPath) {
  const dir = path.dirname(entryPath);
  const text = readFileSync(entryPath, "utf8");
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const match of text.matchAll(EXPORT_LINE)) {
    const iconFile = path.resolve(dir, match[2]);
    for (const part of match[1].split(",")) {
      const alias = part.trim().match(DEFAULT_AS);
      if (alias) map.set(alias[1], iconFile);
    }
  }
  return map;
}

/**
 * Extract named value imports from `"lucide-react"` in `source`.
 * @param {string} source
 * @param {Map<string, string>} iconMap
 * @returns {Set<string>}
 */
function lucideNamesIn(source, iconMap) {
  /** @type {Set<string>} */
  const names = new Set();
  if (!source.includes("lucide-react")) return names;
  for (const match of source.matchAll(LUCIDE_IMPORT)) {
    for (const raw of match[1].split(",")) {
      const item = raw
        .replace(/\/\/[^\n]*/g, "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .trim();
      if (!item || item.startsWith("type ")) continue;
      const spec = item.match(/^(\w+)(?:\s+as\s+\w+)?$/);
      if (spec && iconMap.has(spec[1])) names.add(spec[1]);
    }
  }
  return names;
}

/**
 * Resolve a static relative or `@/` import to a source file path.
 * @param {string} app
 * @param {string} fromFile
 * @param {string} specifier
 * @returns {string | null}
 */
function resolveLocalImport(app, fromFile, specifier) {
  let base;
  if (specifier.startsWith("@/")) {
    base = path.resolve(app, "../../src", specifier.slice(2));
  } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    base = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return null;
  }
  if (existsSync(base) && SOURCE_EXTS.includes(path.extname(base))) return base;
  for (const ext of SOURCE_EXTS) {
    if (existsSync(base + ext)) return base + ext;
  }
  for (const ext of SOURCE_EXTS) {
    const idx = path.join(base, `index${ext}`);
    if (existsSync(idx)) return idx;
  }
  return null;
}

/**
 * Walk static imports starting at `viewer/main.tsx` and collect every icon file
 * path statically reachable by the shell.
 * @param {string} app
 * @param {Map<string, string>} iconMap
 * @returns {Set<string>}
 */
export function findShellIconFiles(app, iconMap) {
  const entry = path.join(app, "viewer/main.tsx");
  /** @type {Set<string>} */
  const iconFiles = new Set();
  if (!existsSync(entry)) return iconFiles;
  /** @type {Set<string>} */
  const visited = new Set([entry]);
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    if (!file) continue;
    const text = readFileSync(file, "utf8");
    for (const name of lucideNamesIn(text, iconMap)) {
      const iconFile = iconMap.get(name);
      if (iconFile) iconFiles.add(iconFile);
    }
    for (const match of text.matchAll(STATIC_IMPORT)) {
      const next = resolveLocalImport(app, file, match[1]);
      if (next && !visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return iconFiles;
}

/**
 * Rewrite value imports from `"lucide-react"` into `pages-lucide:shell` and
 * `pages-lucide:deferred`. Type-only specifiers and non-icon exports are left
 * untouched. Returns `null` when nothing changed.
 * @param {string} source
 * @param {Map<string, string>} iconMap
 * @param {Set<string>} shellIconFiles
 * @returns {string | null}
 */
export function rewriteLucideImports(source, iconMap, shellIconFiles) {
  if (!source.includes("lucide-react")) return null;
  let changed = false;
  const output = source.replace(LUCIDE_IMPORT, (full, specifiers) => {
    /** @type {string[]} */
    const shell = [];
    /** @type {string[]} */
    const deferred = [];
    /** @type {string[]} */
    const remaining = [];
    for (const raw of specifiers.split(",")) {
      const item = raw
        .replace(/\/\/[^\n]*/g, "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .trim();
      if (!item) continue;
      if (item.startsWith("type ")) {
        remaining.push(item);
        continue;
      }
      const match = item.match(/^(\w+)(?:\s+as\s+(\w+))?$/);
      if (!match) {
        remaining.push(item);
        continue;
      }
      const imported = match[1];
      const local = match[2] ?? imported;
      const iconPath = iconMap.get(imported);
      if (!iconPath) {
        remaining.push(item);
        continue;
      }
      const spec = local === imported ? imported : `${imported} as ${local}`;
      if (shellIconFiles.has(iconPath)) shell.push(spec);
      else deferred.push(spec);
      changed = true;
    }
    if (!shell.length && !deferred.length) return full;
    /** @type {string[]} */
    const lines = [];
    if (shell.length) lines.push(`import { ${shell.join(", ")} } from "${SHELL_BARREL}";`);
    if (deferred.length) lines.push(`import { ${deferred.join(", ")} } from "${DEFERRED_BARREL}";`);
    if (remaining.length) lines.push(`import { ${remaining.join(", ")} } from "lucide-react";`);
    return lines.join("\n");
  });
  return changed ? output : null;
}

/**
 * Build the JS source for one virtual icon barrel.
 * @param {Map<string, string>} iconMap
 * @param {(iconFile: string) => boolean} include
 * @returns {string}
 */
function barrelSource(iconMap, include) {
  /** @type {string[]} */
  const lines = [];
  for (const [name, iconFile] of iconMap) {
    if (include(iconFile)) {
      lines.push(`export { default as ${name} } from ${JSON.stringify(iconFile)};`);
    }
  }
  return lines.join("\n");
}

/** @param {string} ext
 * @returns {import("esbuild").Loader} */
function loaderFor(ext) {
  if (ext === ".tsx") return "tsx";
  if (ext === ".jsx") return "jsx";
  if (ext === ".ts" || ext === ".mts" || ext === ".cts") return "ts";
  return "js";
}

/** @param {string} app
 * @returns {import("esbuild").Plugin} */
export function browserLucidePlugin(app) {
  /** @type {Map<string, string> | undefined} */
  let iconMap;
  /** @type {string | undefined} */
  let lucideDir;
  try {
    const require = createRequire(path.join(app, "package.json"));
    const pkgPath = require.resolve("lucide-react/package.json");
    const entryPath = path.join(path.dirname(pkgPath), "dist/esm/lucide-react.mjs");
    if (existsSync(entryPath)) {
      lucideDir = path.dirname(entryPath);
      iconMap = loadLucideIconMap(entryPath);
    }
  } catch {
    iconMap = undefined;
  }
  return {
    name: "pages-lucide-split",
    setup(b) {
      if (!iconMap || !lucideDir || iconMap.size === 0) return;
      const icons = iconMap;
      const resolveDir = lucideDir;
      const shellIconFiles = findShellIconFiles(app, icons);
      b.onResolve({ filter: /^pages-lucide:(shell|deferred)$/ }, (args) => ({
        path: args.path,
        namespace: "pages-lucide",
      }));
      b.onLoad({ filter: /^pages-lucide:shell$/, namespace: "pages-lucide" }, () => ({
        contents: barrelSource(icons, (file) => shellIconFiles.has(file)),
        loader: "js",
        resolveDir,
      }));
      b.onLoad({ filter: /^pages-lucide:deferred$/, namespace: "pages-lucide" }, () => ({
        contents: barrelSource(icons, (file) => !shellIconFiles.has(file)),
        loader: "js",
        resolveDir,
      }));
      b.onLoad({ filter: /\.(?:[cm]?[jt]s|[jt]sx)$/ }, (args) => {
        if (args.namespace !== "file") return;
        if (args.path.includes(`${path.sep}node_modules${path.sep}`)) return;
        const source = readFileSync(args.path, "utf8");
        const rewritten = rewriteLucideImports(source, icons, shellIconFiles);
        if (rewritten === null) return;
        return {
          contents: rewritten,
          loader: loaderFor(path.extname(args.path)),
          resolveDir: path.dirname(args.path),
        };
      });
    },
  };
}
