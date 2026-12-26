import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { expectedBindings, outputStructuralConfig, structuralConfig } from "./cloudflare-stage.mjs";
import {
  bootstrapDigest,
  checkFrame,
  checkNoRoutes,
  checkOutputConfig,
  checkPagesConfig,
  eventually,
  frameUrlInShell,
  parseWranglerFile,
  structuralDrift,
  withoutCiWorkerBinding,
  writeStagedConfig,
} from "./deploy-cloudflare.mjs";
import { generateKeyring, targetOf } from "./cloudflare-session-keys.mjs";
import { parseKeyring } from "./session-keys.mjs";
import { OUTPUT_FRAME_PATH } from "../shared/output-frame-paths.ts";
import { outputFrameAssets } from "../worker/output-frame-config.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const directory = path.join(here, "../deploy/susu-prod");
const receipt = { output_frame_path: "/frame/v2/" };
const susu = () => parseWranglerFile(readFileSync(path.join(directory, "wrangler.jsonc"), "utf8"));
const susuOutput = () =>
  parseWranglerFile(readFileSync(path.join(directory, "wrangler.output.jsonc"), "utf8"));
const clone = (value) => JSON.parse(JSON.stringify(value));
const withVars = (frame, origin = "https://app.example.com") => ({
  vars: { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin, PAGES_OUTPUT_FRAME_URL: frame },
});

test("the bootstrap digest is the one attribute-free script's text", () => {
  const body = "console.log(1)";
  assert.equal(
    bootstrapDigest(`<html><script>${body}</script></html>`),
    createHash("sha256").update(body).digest("hex"),
  );
  assert.throws(() => bootstrapDigest("<script>a</script><script>b</script>"));
  assert.throws(() => bootstrapDigest('<script src="x">a</script>'));
  assert.throws(() => bootstrapDigest("<html></html>"));
});

test("the frame URL must be this build's path on another origin", () => {
  assert.equal(
    checkFrame(withVars("https://frames.example.net/frame/v2/"), receipt).href,
    "https://frames.example.net/frame/v2/",
  );
  assert.throws(
    () => checkFrame(withVars("https://frames.example.net/frame/v1/"), receipt),
    /path/,
  );
  assert.throws(
    () => checkFrame(withVars("https://app.example.com/frame/v2/"), receipt),
    /different origin/,
  );
  // Same host on another port: cookies ignore ports, and the Worker compares hosts.
  assert.throws(
    () => checkFrame(withVars("https://app.example.com:8443/frame/v2/"), receipt),
    /different origin/,
  );
  assert.throws(
    () => checkFrame(withVars("http://frames.example.net/frame/v2/"), receipt),
    /https/,
  );
  assert.throws(
    () => checkFrame(withVars("https://frames.example.net/frame/v2/?x=1"), receipt),
    /query/,
  );
  assert.throws(() => checkFrame(withVars("not a url"), receipt), /URLs/);
  assert.throws(() =>
    checkFrame({ vars: { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://a.example.com" } }, receipt),
  );
});

test("a Wrangler file that would attach a route, DNS record or workers.dev address is refused", () => {
  const base = { workers_dev: false };
  checkNoRoutes(base);
  const refused = [
    { ...base, routes: [] },
    { ...base, routes: [{ pattern: "x.example", custom_domain: true }] },
    { ...base, route: "x.example/*" },
    { ...base, custom_domain: true },
    { workers_dev: true },
    // workers_dev omitted: Wrangler would enable the workers.dev address.
    {},
    { ...base, env: { staging: { routes: ["staging.example/*"] } } },
    { ...base, env: { staging: { workers_dev: true } } },
  ];
  for (const config of refused)
    assert.throws(() => checkNoRoutes(config), /Remove|Set/, JSON.stringify(config));
  // The same text in every spelling TOML or JSONC allows, read structurally.
  for (const text of [
    '{ "workers_dev": false, "routes": [{"pattern":"x"}] }',
    '{ "workers_dev": false, // note\n "route" : "x/*" }',
    '{ "workers_dev" : true }',
    '{ "workers_dev": false, "env": { "a": { "routes": [] } } }',
  ])
    assert.throws(() => checkNoRoutes(parseWranglerFile(text)), /Remove|Set/, text);
  // A comment that mentions a route is not one.
  checkNoRoutes(parseWranglerFile('{ // No routes: attach by hand\n "workers_dev": false }'));
});

test("a duplicate key cannot hide a route or a structural field", () => {
  assert.throws(() => parseWranglerFile('{ "routes": [], "routes": [] }'), /twice/);
  assert.throws(() => parseWranglerFile('{ "vars": { "A": "1" }, "vars": {} }'), /twice/);
  assert.throws(() => parseWranglerFile('{ "a": 1 "b": 2 }'), /not valid JSONC/);
  assert.throws(() => parseWranglerFile("[]"), /object/);
  assert.deepEqual(parseWranglerFile('{ /* c */ "a": [1,], }'), { a: [1] });
});

test("the committed susu-prod files pass against the current build", () => {
  const frame = checkPagesConfig(susu(), { output_frame_path: OUTPUT_FRAME_PATH });
  assert.equal(frame.href, `https://pages.sususercontent.com${OUTPUT_FRAME_PATH}`);
  checkOutputConfig(susuOutput());
});

test("the Pages Worker's file keeps its deployment's own settings and no route", () => {
  const config = susu();
  assert.equal(config.name, "pages");
  assert.equal(config.workers_dev, false);
  assert.equal(config.routes, undefined);
  assert.equal(config.vars.NOTEBOOK_CLOUD_PUBLIC_ORIGIN, "https://app.susu.dev");
  assert.equal(config.vars.PAGES_AUTHSU_URL, "https://auth.susu.dev");
  assert.deepEqual(
    config.d1_databases.map((d) => d.binding).sort(),
    [...expectedBindings().d1].sort(),
  );
  assert.deepEqual(
    config.r2_buckets.map((r) => r.binding),
    expectedBindings().r2,
  );
  assert.deepEqual(config.queues, {
    consumers: [{ queue: "authsu-sync", dead_letter_queue: "authsu-sync-dlq", max_retries: 24 }],
  });
  // Paths are inside the staged package, never a checkout or dist path.
  assert.equal(config.main, "worker/index.js");
  assert.equal(config.assets.directory, "public");
});

test("the output Worker's file matches the build's compatibility date and holds nothing else", () => {
  const config = susuOutput();
  assert.equal(config.compatibility_date, outputStructuralConfig().compatibility_date);
  assert.equal(config.main, outputStructuralConfig().main);
  assert.equal(config.no_bundle, true);
  assert.equal(config.name, "pages-outputs");
  assert.equal(config.routes, undefined);
  for (const extra of [{ vars: { A: "b" } }, { d1_databases: [] }, { routes: [] }])
    assert.throws(() => checkOutputConfig({ ...clone(config), ...extra }));
  assert.throws(
    () => checkOutputConfig({ ...clone(config), compatibility_date: "2026-01-01" }),
    /compatibility_date/,
  );
  assert.throws(
    () => checkOutputConfig({ ...clone(config), main: "dist/output/worker.js" }),
    /main/,
  );
  const { name: _name, ...nameless } = clone(config);
  assert.throws(() => checkOutputConfig(nameless), /name/);
});

test("drift is reported for a missing field, a changed field and a missing or changed structural var", () => {
  const expected = structuralConfig();
  assert.deepEqual(structuralDrift(clone(susu()), expected), []);
  // Every structural field, removed: each is named.
  for (const field of Object.keys(expected)) {
    const config = clone(susu());
    delete config[field];
    const problems = structuralDrift(config, expected, "wrangler.jsonc");
    if (field === "vars") assert.equal(problems.length, Object.keys(expected.vars).length, field);
    else assert.match(problems.join("\n"), new RegExp(`no ${field};`), field);
    assert.throws(
      () => checkPagesConfig(config, receipt, "wrangler.jsonc"),
      /Copy the structural fields/,
    );
  }
  // Every structural field, changed.
  for (const field of Object.keys(expected).filter((f) => f !== "vars")) {
    const config = clone(susu());
    config[field] = field === "compatibility_date" ? "2020-01-01" : { changed: true };
    assert.match(
      structuralDrift(config, expected, "wrangler.jsonc").join("\n"),
      new RegExp(`${field} is .*the build requires`),
      field,
    );
  }
  // A subtle change inside a nested field: a cron, a migration, an asset flag.
  const crons = clone(susu());
  crons.triggers.crons.pop();
  assert.match(structuralDrift(crons, expected).join(), /triggers is/);
  const migrations = clone(susu());
  migrations.migrations[2].new_sqlite_classes = ["Other"];
  assert.match(structuralDrift(migrations, expected).join(), /migrations is/);
  const assets = clone(susu());
  assets.assets.run_worker_first = false;
  assert.match(structuralDrift(assets, expected).join(), /assets is/);
  const traces = clone(susu());
  traces.observability = { enabled: true };
  assert.match(structuralDrift(traces, expected).join(), /observability is/);
  // Each structural var, missing and changed.
  for (const key of Object.keys(expected.vars)) {
    const missing = clone(susu());
    delete missing.vars[key];
    assert.match(structuralDrift(missing, expected).join(), new RegExp(`no var ${key};`));
    const changed = clone(susu());
    changed.vars[key] = "other";
    assert.match(structuralDrift(changed, expected).join(), new RegExp(`var ${key} is "other"`));
  }
  // Key order never matters; a deployment's own vars and fields are not compared.
  const reordered = { ...clone(susu()), vars: { ...susu().vars, PAGES_EXTRA: "1" } };
  assert.deepEqual(structuralDrift(reordered, expected), []);
  // The structural set is read from the build, so a new field there is demanded here.
  assert.match(
    structuralDrift(clone(susu()), { ...expected, future_field: 1 }).join(),
    /no future_field/,
  );
  // One error names every drifted field.
  const both = clone(susu());
  delete both.triggers;
  both.compatibility_date = "2020-01-01";
  assert.throws(
    () => checkPagesConfig(both, receipt, "wrangler.jsonc"),
    (error) => /no triggers;/.test(error.message) && /compatibility_date is/.test(error.message),
  );
});

test("the bindings the code expects must be bound", () => {
  const dropped = clone(susu());
  dropped.d1_databases = dropped.d1_databases.filter((d) => d.binding !== "PAGES_USAGE");
  assert.throws(() => checkPagesConfig(dropped, receipt), /PAGES_USAGE/);
  const unnamed = clone(susu());
  delete unnamed.r2_buckets[0].bucket_name;
  assert.throws(() => checkPagesConfig(unnamed, receipt), /PAGES_ASSETS/);
  const extra = clone(susu());
  extra.d1_databases.push({ binding: "OTHER", database_name: "x", database_id: "y" });
  assert.throws(() => checkPagesConfig(extra, receipt), /exactly/);
  const clash = clone(susu());
  clash.vars.DB = "x";
  assert.throws(() => checkPagesConfig(clash, receipt), /name of a binding/);
});

test("the Pages file's frame must be this build's path on a different origin", () => {
  const config = clone(susu());
  config.vars.PAGES_OUTPUT_FRAME_URL = "https://app.susu.dev/frame/v2/";
  assert.throws(() => checkPagesConfig(config, receipt), /different origin/);
  config.vars.PAGES_OUTPUT_FRAME_URL = "https://pages.sususercontent.com/frame/v9/";
  assert.throws(() => checkPagesConfig(config, receipt), /path/);
});

test("the output Worker is not bound to the Worker the CI build is connected to", () => {
  const env = { PATH: "/bin", WRANGLER_CI_OVERRIDE_NAME: "pages", WRANGLER_CI_MATCH_TAG: "abc" };
  assert.deepEqual(withoutCiWorkerBinding(env), { PATH: "/bin" });
  assert.equal(env.WRANGLER_CI_OVERRIDE_NAME, "pages");
});

test("staged config is written beside the staged modules, so its paths cannot leave the stage", (t) => {
  const stage = mkdtempSync(path.join(os.tmpdir(), "deploy-stage-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));
  const file = writeStagedConfig(susuOutput(), stage, "wrangler.deploy.json");
  assert.equal(path.dirname(file), stage);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), susuOutput());
});

test("the app shell's frame URL is read from the meta tag the Worker writes", async () => {
  const frame = "https://pages.sususercontent.com/frame/v2/";
  assert.equal(
    frameUrlInShell(`<head><meta name="pages-output-frame-url" content="${frame}" /></head>`),
    frame,
  );
  assert.equal(frameUrlInShell("<head></head>"), undefined);
  // The real Worker output, escaping and all.
  const assets = outputFrameAssets(
    {
      fetch: async () =>
        new Response("<html><head></head><body></body></html>", {
          headers: { "content-type": "text/html" },
        }),
    },
    frame,
    "https://app.susu.dev",
  );
  const home = await (await assets.fetch(new Request("https://app.susu.dev/"))).text();
  assert.equal(frameUrlInShell(home), frame);
  assert.equal(
    frameUrlInShell(home.replace(frame, "https://other.example/frame/v2/")) === frame,
    false,
  );
});

test("verification retries what can clear and fails at once on a permanent error", async () => {
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls < 3) throw Object.assign(new TypeError("fetch failed"));
    return "ok";
  };
  assert.equal(await eventually("x", flaky, { attempts: 5, delayMs: 1 }), "ok");
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(
    eventually(
      "frame",
      async () => {
        calls++;
        throw new Error("PAGES_OUTPUT_FRAME_URL is not a URL");
      },
      { attempts: 5, delayMs: 1 },
    ),
    /frame: PAGES_OUTPUT_FRAME_URL is not a URL/,
  );
  assert.equal(calls, 1);
  await assert.rejects(
    eventually(
      "app",
      async () => {
        throw new TypeError("fetch failed");
      },
      { attempts: 2, delayMs: 1 },
    ),
    /app: fetch failed/,
  );
});

test("a generated keyring is valid and new each time", () => {
  const a = parseKeyring(generateKeyring());
  assert.equal(a.active, "k1");
  assert.ok(a.activated_at.k1);
  assert.notEqual(a.keys.k1, parseKeyring(generateKeyring()).keys.k1);
  assert.ok(Buffer.byteLength(a.keys.k1) >= 32);
});

test("the keyring script targets the Worker the Pages Wrangler file names", () => {
  assert.deepEqual(targetOf(directory), {
    name: "pages",
    account: "81eb4597e742b42f6342d1543d5cde1c",
  });
});
