// @ts-check
// Deploy one Cloudflare deployment of this build: the output (user frame)
// Worker first, then the Pages Worker. It is the deploy command for
// Cloudflare Workers Builds (or any CI) on a repository checkout
// (DEPLOYMENT.md, "Continuous deployment from Cloudflare Workers Builds"):
//
//   build command   pnpm run setup && pnpm run build
//   deploy command  node scripts/deploy-cloudflare.mjs deploy/susu-prod
//   root directory  apps/pages
//
// A deployment is a directory holding the operator's own Wrangler file for
// each Worker (see deploy/susu-prod):
//
//   wrangler.jsonc          the Pages Worker
//   wrangler.output.jsonc   the output Worker
//
// The files are JSONC because Wrangler reads that natively and Node can read
// it with the TypeScript parser this app already depends on; there is no TOML
// parser in the workspace.
//
// This script stages the build the receipt certifies, checks the operator's
// files against it, and runs Wrangler. It deploys code and configuration that
// the commit decides, and nothing else:
//
// - It never creates a DNS record or route. A Wrangler file with `routes`,
//   `route`, `custom_domain` or `workers_dev: true` is refused, in any
//   environment table. Attach the domains once by hand.
// - It never reads or sets a secret. Set the session keyring once with
//   scripts/cloudflare-session-keys.mjs.
// - Plain variables come from the committed file on every deploy, so a
//   variable set only in the dashboard is removed.
// - Each file must mirror every structural field and variable the current
//   build fixes (structuralConfig() and outputStructuralConfig() in
//   cloudflare-stage.mjs). Upstream changes them with the code, so a stale
//   file fails here, by field name, instead of deploying a Worker the build
//   cannot run on.
//
// Both Workers deploy from the staged package, not from dist and not from a
// path in the operator's file: `main` and `assets.directory` are resolved
// against the stage, so the module deployed is the one the build receipt
// certifies. The output Worker deploys before the Pages Worker, so a viewer
// never mounts a frame path the shell doesn't serve.
//
// The tree must be clean and `pnpm run build` must have run on it
// (cleanBuildDist).
//
//   --dry-run   stage and dry-run both deploys; upload nothing. Use it as a
//               non-production branch command.
//   --verify    after deploying, check the live frame shell and the app over
//               their public origins. They answer only once the domains are
//               attached, so leave it off for the first deploy.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  cleanBuildDist,
  expectedBindings,
  outputStructuralConfig,
  stageOutputWorker,
  stageWithConfig,
  structuralConfig,
} from "./cloudflare-stage.mjs";
import { isRecord, readBuildReceipt } from "./stage-artifacts.mjs";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const wrangler = path.join(app, "node_modules/.bin/wrangler");
/** @param {string} text */
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
/** @param {unknown} a
 * @param {unknown} b */
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/** `value` with object keys sorted, so key order never decides equality.
 * @param {unknown} value
 * @returns {unknown} */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value))
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  return value;
}

/** A configuration problem: permanent, never retried.
 * @param {string} message */
const refuse = (message) => new Error(message);

/** Parse a JSONC Wrangler file. Duplicate keys, trailing commas and comments
 * are allowed by Wrangler's parser; a syntax error is not.
 * @param {string} text
 * @param {string} [name]
 * @returns {Record<string, unknown>} */
export function parseWranglerFile(text, name = "the Wrangler file") {
  /** @type {typeof import("typescript")} */
  const ts = createRequire(import.meta.url)("typescript");
  const { config, error } = ts.parseConfigFileTextToJson(name, text);
  if (error)
    throw refuse(
      `${name} is not valid JSONC: ${ts.flattenDiagnosticMessageText(error.messageText, " ")}`,
    );
  if (!isRecord(config)) throw refuse(`${name} must hold one JSON object`);
  assertNoDuplicateKeys(text, name);
  return config;
}

/** Wrangler and JSON.parse keep the last of two equal keys. A duplicated
 * `routes` or `vars` key would hide a value from every check here, so refuse
 * any duplicate at any depth.
 * @param {string} text
 * @param {string} name */
function assertNoDuplicateKeys(text, name) {
  /** @type {typeof import("typescript")} */
  const ts = createRequire(import.meta.url)("typescript");
  const source = ts.parseJsonText(name, text);
  /** @param {import("typescript").Node} node */
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const seen = new Set();
      for (const property of node.properties) {
        const key =
          property.name && (ts.isStringLiteralLike(property.name) || ts.isIdentifier(property.name))
            ? property.name.text
            : undefined;
        if (key === undefined) continue;
        if (seen.has(key)) throw refuse(`${name} names ${JSON.stringify(key)} twice`);
        seen.add(key);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

/** Refuse a Wrangler file that would create a route or DNS record, or serve
 * the Worker on workers.dev. Domains are attached by hand, so a deploy never
 * changes where a Worker is served. The check reads the parsed file, at the
 * top level and in every `env` table, and is blind to formatting: a `[[routes]]`
 * table, a quoted key, an inline table or `"workers_dev" : true` are all caught.
 * @param {Record<string, unknown>} config
 * @param {string} [name] */
export function checkNoRoutes(config, name = "the Wrangler file") {
  /** @param {Record<string, unknown>} table
   * @param {string} where */
  const check = (table, where) => {
    for (const key of ["routes", "route", "custom_domain"])
      if (key in table)
        throw refuse(`Remove ${where}${key} from ${name}: this script never creates a route`);
    if ("workers_dev" in table && table.workers_dev !== false)
      throw refuse(
        `Set ${where}workers_dev to false in ${name}: this script never adds an address`,
      );
  };
  check(config, "");
  if ("env" in config) {
    if (!isRecord(config.env)) throw refuse(`${name} env must be a table of environments`);
    for (const [env, table] of Object.entries(config.env)) {
      if (!isRecord(table)) throw refuse(`${name} env.${env} must be a table`);
      check(table, `env.${env}.`);
    }
  }
  // With `workers_dev` omitted Wrangler enables workers.dev for a Worker
  // deployed without a route, so the file must say false.
  if (config.workers_dev !== false)
    throw refuse(
      `Set workers_dev to false in ${name}: it is the Wrangler default of true otherwise`,
    );
}

/** Every difference between `file` and the structural `expected` fields and
 * vars, as one message per drifted field. `expected` is structuralConfig() or
 * outputStructuralConfig(): a field the operator file lacks, holds with another
 * value, or (for `vars`) a structural var it lacks or changes. Other vars and
 * fields are the deployment's own and are not compared.
 * @param {Record<string, unknown>} file
 * @param {Record<string, unknown>} expected
 * @param {string} [name]
 * @returns {string[]} */
export function structuralDrift(file, expected, name = "the Wrangler file") {
  /** @type {string[]} */
  const problems = [];
  for (const [field, value] of Object.entries(expected)) {
    if (field === "vars") {
      const have = isRecord(file.vars) ? file.vars : {};
      for (const [key, wanted] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
        if (!(key in have))
          problems.push(`${name} has no var ${key}; the build requires ${show(wanted)}`);
        else if (!same(have[key], wanted))
          problems.push(
            `${name} var ${key} is ${show(have[key])}; the build requires ${show(wanted)}`,
          );
      }
    } else if (!(field in file))
      problems.push(`${name} has no ${field}; the build requires ${show(value)}`);
    else if (!same(file[field], value))
      problems.push(`${name} ${field} is ${show(file[field])}; the build requires ${show(value)}`);
  }
  return problems;
}

/** @param {unknown} value */
const show = (value) => JSON.stringify(value);

/** Throw one error naming every drifted structural field.
 * @param {Record<string, unknown>} file
 * @param {Record<string, unknown>} expected
 * @param {string} name */
export function checkStructural(file, expected, name) {
  const problems = structuralDrift(file, expected, name);
  if (problems.length)
    throw refuse(
      `${problems.join("\n")}\nCopy the structural fields from structuralConfig() / outputStructuralConfig() in scripts/cloudflare-stage.mjs (DEPLOYMENT.md, "The operator's Wrangler file").`,
    );
}

/** Check the Pages Worker's file against this build: structural fields, the
 * binding names the code expects, and the plain vars a deployment must name.
 * Returns the frame URL. Throws one error for every drifted field.
 * @param {Record<string, unknown>} config
 * @param {Record<string, unknown>} receipt
 * @param {string} [name] */
export function checkPagesConfig(config, receipt, name = "wrangler.jsonc") {
  checkNoRoutes(config, name);
  checkStructural(config, /** @type {Record<string, unknown>} */ (structuralConfig()), name);
  checkBindings(config, name);
  return checkFrame(config, receipt, name);
}

/** The output Worker's file against this build: structural fields, no
 * binding, var or route of any kind.
 * @param {Record<string, unknown>} config
 * @param {string} [name] */
export function checkOutputConfig(config, name = "wrangler.output.jsonc") {
  checkNoRoutes(config, name);
  checkStructural(config, outputStructuralConfig(), name);
  const allowed = new Set([
    ...Object.keys(outputStructuralConfig()),
    "name",
    "account_id",
    "workers_dev",
    "preview_urls",
  ]);
  const extra = Object.keys(config).filter((key) => !allowed.has(key));
  if (extra.length)
    throw refuse(
      `${name} must not hold ${extra.join(", ")}: the output Worker has no binding, variable, secret or route`,
    );
  if (typeof config.name !== "string" || !config.name)
    throw refuse(`${name} needs the output Worker's name`);
}

/** The D1 and R2 bindings must carry the names the code expects, each bound
 * to a resource, and no variable may reuse a binding's name.
 * @param {Record<string, unknown>} config
 * @param {string} name */
function checkBindings(config, name) {
  const bindings = expectedBindings();
  /** @param {unknown} list
   * @param {string} key */
  const names = (list, key) =>
    Array.isArray(list)
      ? list.map((entry) => (isRecord(entry) && typeof entry[key] === "string" ? entry[key] : ""))
      : [];
  for (const binding of bindings.d1) {
    const entry = Array.isArray(config.d1_databases)
      ? config.d1_databases.find((item) => isRecord(item) && item.binding === binding)
      : undefined;
    if (!entry || typeof entry.database_name !== "string" || !entry.database_name)
      throw refuse(`${name} has no d1_databases entry for ${binding} with a database_name`);
    if (typeof entry.database_id !== "string" || !entry.database_id)
      throw refuse(`${name} d1_databases ${binding} needs a database_id`);
  }
  if (names(config.d1_databases, "binding").length !== bindings.d1.length)
    throw refuse(`${name} d1_databases must bind exactly ${bindings.d1.join(" and ")}`);
  for (const binding of bindings.r2) {
    const entry = Array.isArray(config.r2_buckets)
      ? config.r2_buckets.find((item) => isRecord(item) && item.binding === binding)
      : undefined;
    if (!entry || typeof entry.bucket_name !== "string" || !entry.bucket_name)
      throw refuse(`${name} has no r2_buckets entry for ${binding} with a bucket_name`);
  }
  if (names(config.r2_buckets, "binding").length !== bindings.r2.length)
    throw refuse(`${name} r2_buckets must bind exactly ${bindings.r2.join(" and ")}`);
  const taken = [
    ...names(config.d1_databases, "binding"),
    ...names(config.r2_buckets, "binding"),
    ...(isRecord(config.assets) && typeof config.assets.binding === "string"
      ? [config.assets.binding]
      : []),
  ];
  for (const key of Object.keys(isRecord(config.vars) ? config.vars : {}))
    if (taken.includes(key)) throw refuse(`${name} var ${key} is the name of a binding`);
}

/** The frame document's one attribute-free script, hashed, as the installer
 * checks it for celld targets. Throws when the document has another shape.
 * @param {string} html */
export function bootstrapDigest(html) {
  const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
  if (scripts.length !== 1 || scripts[0][1] !== "")
    throw refuse("The frame document must hold exactly one attribute-free script");
  return sha256(scripts[0][2]);
}

/** Refuse a file whose frame URL isn't the path this build's viewer mounts,
 * or whose frame origin is the app's. Returns the frame URL.
 * @param {Record<string, unknown>} config
 * @param {Record<string, unknown>} receipt
 * @param {string} [name] */
export function checkFrame(config, receipt, name = "the Wrangler file") {
  const vars = isRecord(config.vars) ? config.vars : {};
  const { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin, PAGES_OUTPUT_FRAME_URL: frame } = vars;
  if (typeof origin !== "string" || typeof frame !== "string")
    throw refuse(`${name} vars need NOTEBOOK_CLOUD_PUBLIC_ORIGIN and PAGES_OUTPUT_FRAME_URL`);
  let app, url;
  try {
    app = new URL(origin);
    url = new URL(frame);
  } catch {
    throw refuse(`${name} NOTEBOOK_CLOUD_PUBLIC_ORIGIN and PAGES_OUTPUT_FRAME_URL must be URLs`);
  }
  if (app.protocol !== "https:" || app.origin !== origin)
    throw refuse(`${name} NOTEBOOK_CLOUD_PUBLIC_ORIGIN must be an https origin`);
  if (typeof receipt.output_frame_path !== "string")
    throw refuse("The build receipt names no output_frame_path");
  if (url.protocol !== "https:" || url.search || url.hash || url.username || url.password)
    throw refuse(
      `${name} PAGES_OUTPUT_FRAME_URL must be https, with no credentials, query or fragment`,
    );
  if (url.pathname !== receipt.output_frame_path)
    throw refuse(
      `${name} PAGES_OUTPUT_FRAME_URL path ${url.pathname} is not the path this build mounts, ${receipt.output_frame_path}`,
    );
  // The Worker compares hostnames (shared/output-frame-config.ts); cookies
  // ignore ports and schemes, so refuse the same host on any port too.
  if (url.hostname === app.hostname)
    throw refuse("The frame shell must be on a different origin from the app");
  return url;
}

/** `env` without the variables Cloudflare Workers Builds sets for the Worker
 * it is connected to. Wrangler prefers WRANGLER_CI_OVERRIDE_NAME to a config's
 * `name`, so the output Worker would deploy over the connected Worker, and
 * WRANGLER_CI_MATCH_TAG makes it refuse any other Worker. The output Worker is
 * a different Worker on purpose.
 * @param {NodeJS.ProcessEnv} env */
export function withoutCiWorkerBinding(env) {
  const { WRANGLER_CI_OVERRIDE_NAME: _name, WRANGLER_CI_MATCH_TAG: _tag, ...rest } = env;
  return rest;
}

/** Write the operator's file next to the staged modules it deploys, as JSON.
 * Wrangler resolves `main` and `assets.directory` against the config file, so
 * the operator's own relative paths (`worker/index.js`, `public`, `worker.js`)
 * name the staged copy and nothing outside it: not dist, not the checkout.
 * @param {Record<string, unknown>} config
 * @param {string} directory where the staged modules are
 * @param {string} file */
export function writeStagedConfig(config, directory, file) {
  const out = path.join(directory, file);
  writeFileSync(out, JSON.stringify(config, null, 2) + "\n");
  return out;
}

/** @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv }} [options] */
function run(args, { env = process.env } = {}) {
  console.log(`$ wrangler ${args.join(" ")}`);
  execFileSync(wrangler, args, { cwd: app, stdio: "inherit", env });
}

/** @param {string} url */
async function get(url) {
  // A redirect is a wrong answer, not a page to follow: a custom domain that
  // redirects is not serving the deployed Worker.
  const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
  if (response.status >= 300 && response.status < 400)
    throw new Retryable(
      `${url} redirected (${response.status}) to ${response.headers.get("location")}`,
    );
  return { status: response.status, text: await response.text() };
}

/** A failure that may clear by itself: a custom domain's certificate and DNS
 * take a minute after the first deploy. Every other error is permanent. */
class Retryable extends Error {}

/** Retry only what can clear by itself; a configuration error fails at once.
 * @template T
 * @param {string} label
 * @param {() => Promise<T>} check
 * @param {{ attempts?: number; delayMs?: number }} [options] */
export async function eventually(label, check, { attempts = 24, delayMs = 5_000 } = {}) {
  /** @type {unknown} */
  let last;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await check();
    } catch (error) {
      if (!(error instanceof Retryable) && !isNetworkError(error))
        throw error instanceof Error ? new Error(`${label}: ${error.message}`) : error;
      last = error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error(`${label}: ${last instanceof Error ? last.message : String(last)}`);
}

/** A failure to reach the host (DNS, TLS, connect, timeout), as fetch reports
 * it. Other errors, such as a bad URL, never clear by themselves.
 * @param {unknown} error */
function isNetworkError(error) {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError" || error.name === "AbortError") return true;
  return error instanceof TypeError && error.message === "fetch failed";
}

/** What the shell the Pages Worker serves names for the frame. The Worker adds
 * `<meta name="pages-output-frame-url" content="…">` with the attribute
 * escaped (worker/output-frame-config.ts), so look for that tag and compare its
 * decoded content, rather than searching the page for the URL's text.
 * @param {string} html */
export function frameUrlInShell(html) {
  const tag = /<meta\s+name="pages-output-frame-url"\s+content="([^"]*)"/.exec(html);
  if (!tag) return undefined;
  return tag[1]
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * @param {string[]} argv
 * @param {{ cwd?: string }} [options]
 */
export async function main(argv, { cwd = process.cwd() } = {}) {
  const dryRun = argv.includes("--dry-run");
  const verify = argv.includes("--verify");
  const rest = argv.filter((arg) => arg !== "--dry-run" && arg !== "--verify");
  if (rest.length !== 1 || (dryRun && verify))
    throw refuse("Usage: deploy-cloudflare.mjs DEPLOYMENT_DIR [--dry-run | --verify]");
  const directory = path.resolve(cwd, rest[0]);
  /** @param {string} file */
  const operatorFile = (file) => {
    const filePath = path.join(directory, file);
    if (!existsSync(filePath)) throw refuse(`${filePath} is missing`);
    return parseWranglerFile(readFileSync(filePath, "utf8"), file);
  };
  const pagesConfig = operatorFile("wrangler.jsonc");
  const outputConfig = operatorFile("wrangler.output.jsonc");

  const dist = cleanBuildDist();
  const receipt = readBuildReceipt(dist);
  const frame = checkFrame(pagesConfig, receipt, "wrangler.jsonc");
  checkPagesConfig(pagesConfig, receipt, "wrangler.jsonc");
  checkOutputConfig(outputConfig, "wrangler.output.jsonc");
  const origin = String(
    /** @type {Record<string, unknown>} */ (pagesConfig.vars).NOTEBOOK_CLOUD_PUBLIC_ORIGIN,
  );
  const buildId = String(receipt.build_id);

  // One stage holds the package both Workers deploy from: worker/, public/ and
  // output/worker.js, each checked against the receipt as it is copied.
  const scratch = mkdtempSync(path.join(os.tmpdir(), "pages-cloudflare-"));
  try {
    const stage = path.join(scratch, "release");
    stageWithConfig(dist, stage, structuralConfig());
    stageOutputWorker(dist, stage);
    console.log(`Build ${buildId} staged at ${stage}`);
    // Resolve the operator's `main` and assets directory against the stage:
    // the files the receipt certified, not whatever a path points at.
    const appFile = writeStagedConfig(pagesConfig, stage, "wrangler.deploy.json");
    const outputFile = writeStagedConfig(
      outputConfig,
      path.join(stage, "output"),
      "wrangler.deploy.json",
    );

    if (dryRun) {
      run(["deploy", "--config", outputFile, "--dry-run"], {
        env: withoutCiWorkerBinding(process.env),
      });
      run(["deploy", "--config", appFile, "--dry-run"]);
      console.log("Dry run only; nothing was uploaded.");
      return;
    }

    run(["deploy", "--config", outputFile], { env: withoutCiWorkerBinding(process.env) });
    run(["deploy", "--config", appFile]);
    console.log(`Deployed build ${buildId}: ${pagesConfig.name} and ${outputConfig.name}.`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (!verify) return;

  await verifyLive({ frame, origin, receipt });
}

/** Check the live frame shell and the app over their public origins.
 * @param {{ frame: URL; origin: string; receipt: Record<string, unknown> }} live */
export async function verifyLive({ frame, origin, receipt }) {
  await eventually("output Worker", async () => {
    const health = await get(new URL("/health", frame.origin).href);
    if (health.status !== 200 || health.text.trim() !== `pages-output-v2 ${receipt.build_id}`)
      throw new Retryable(`/health answered ${health.status} ${health.text.trim().slice(0, 80)}`);
    const shell = await get(frame.href);
    if (shell.status !== 200) throw new Retryable(`${frame.pathname} answered ${shell.status}`);
    if (bootstrapDigest(shell.text) !== receipt.output_frame_bootstrap_sha256)
      throw new Retryable("The frame bootstrap differs from this build's receipt");
  });
  console.log(`Output Worker serves ${frame.href} at build ${receipt.build_id}`);
  await eventually("Pages Worker", async () => {
    const health = await get(new URL("/health", origin).href);
    if (health.status !== 200) throw new Retryable(`/health answered ${health.status}`);
    const home = await get(new URL("/", origin).href);
    if (home.status !== 200) throw new Retryable(`/ answered ${home.status}`);
    const named = frameUrlInShell(home.text);
    if (named !== frame.href)
      throw new Retryable(
        `The app shell names ${named === undefined ? "no frame URL" : named}, not ${frame.href}`,
      );
  });
  console.log(`Pages Worker answers at ${origin}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
