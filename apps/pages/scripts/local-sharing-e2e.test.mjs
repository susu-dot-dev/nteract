import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  APP_CLIENT_ID,
  APP_CLIENT_SECRET,
  authsuIntrospectUrl,
  fixtureAuthsuFetch,
  generateFixtureAuthsuTokens,
} from "./fixtures/local-authsu.mjs";
import { DEFAULT_SUITE, SUITES, selectSuite } from "./local-sharing-suites.mjs";
import { createStepLogger, smokeEnv } from "./smoke-harness.ts";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("local-sharing suite table resolves every flag to existing script and fixture files", () => {
  assert.equal(selectSuite([]), DEFAULT_SUITE);
  assert.equal(selectSuite(["--skip-build"]), DEFAULT_SUITE);

  const seenFlags = new Set();
  for (const suite of [DEFAULT_SUITE, ...SUITES]) {
    if (suite.flag !== null) {
      assert.ok(!seenFlags.has(suite.flag), `duplicate flag ${suite.flag}`);
      seenFlags.add(suite.flag);
      assert.equal(selectSuite([suite.flag]), suite);
    }
    assert.ok(existsSync(path.join(appRoot, suite.script)), `missing suite script ${suite.script}`);
    assert.ok(
      existsSync(path.join(appRoot, "scripts/fixtures", suite.worker)),
      `missing suite worker ${suite.worker}`,
    );
  }

  assert.throws(() => selectSuite(["--images", "--views"]), /Choose one qualification/);
  assert.equal(selectSuite(["--admission"]).ipc, true);
  assert.equal(selectSuite(["--build-update"]).needsReceipt, true);
  assert.equal(selectSuite(["--render-link"]).renderLinks, true);
  assert.equal(selectSuite(["--mcp-images"]).imageSource, true);
  assert.equal(selectSuite(["--cold-open"]).longTimeout, true);
});

test("smokeEnv rejects non-localhost origins and missing required key files", async () => {
  const prevOrigin = process.env.PAGES_ORIGIN;
  const prevKeys = process.env.PAGES_E2E_KEY_FILE;
  try {
    process.env.PAGES_ORIGIN = "https://pages.example";
    await assert.rejects(
      smokeEnv({ defaultOutput: "/tmp/pages-smoke-harness-test" }),
      /localhost|http:/,
    );
    process.env.PAGES_ORIGIN = "http://localhost:9894";
    delete process.env.PAGES_E2E_KEY_FILE;
    await assert.rejects(
      smokeEnv({
        defaultOutput: "/tmp/pages-smoke-harness-test",
        requireKeys: true,
        keyHint: "missing keys",
      }),
      /missing keys/,
    );
  } finally {
    if (prevOrigin === undefined) delete process.env.PAGES_ORIGIN;
    else process.env.PAGES_ORIGIN = prevOrigin;
    if (prevKeys === undefined) delete process.env.PAGES_E2E_KEY_FILE;
    else process.env.PAGES_E2E_KEY_FILE = prevKeys;
  }

  const report = { completed: [] };
  const complete = createStepLogger("Test E2E", report);
  complete("step one");
  assert.deepEqual(report.completed, ["step one"]);
});

test("local authsu provider denies unknown tokens and external network access", async () => {
  const appOrigin = "http://localhost:1234";
  const authsuOrigin = "http://127.0.0.1:4321";
  const introspectUrl = authsuIntrospectUrl(authsuOrigin);
  const basic = `Basic ${Buffer.from(`${APP_CLIENT_ID}:${APP_CLIENT_SECRET}`).toString("base64")}`;
  const { keys, responses } = generateFixtureAuthsuTokens({ appOrigin, issuer: authsuOrigin });
  const calls = [];
  const fetch = fixtureAuthsuFetch(
    appOrigin,
    authsuOrigin,
    APP_CLIENT_SECRET,
    responses,
    async (url) => {
      calls.push(url);
      return new Response("local");
    },
  );
  const introspect = (token, auth = basic) =>
    fetch(introspectUrl, {
      method: "POST",
      headers: {
        authorization: auth,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ token }),
    });
  assert.equal((await introspect(keys.editor, "Basic bad")).status, 401);
  assert.equal((await (await introspect("susu_at_unknown")).json()).active, false);
  const identity = await (await introspect(keys.editor)).json();
  assert.equal(identity.active, true);
  assert.equal(identity.sub, "alice-editor");
  assert.deepEqual(identity.act, { sub: "agent-alice-editor" });
  assert.equal(identity.scope, "pages:read pages:write");
  assert.equal(responses[keys.reader].body.scope, "pages:read");
  await assert.rejects(
    fetch("https://auth.anaconda.com/api/auth/sessions/whoami"),
    /external network/,
  );
  await assert.rejects(fetch("http://localhost:9999/health"), /external network/);
  assert.equal((await fetch("http://localhost:1234/health")).status, 200);
  assert.equal(calls.length, 0);
  assert.equal((await fetch("http://localhost:1234/api/ping")).status, 200);
  assert.equal(calls.length, 1);
  assert.throws(
    () =>
      fixtureAuthsuFetch(
        "https://pages.example",
        authsuOrigin,
        APP_CLIENT_SECRET,
        responses,
        fetch,
      ),
    /loopback/,
  );
  assert.equal(
    Object.keys(responses).some((key) =>
      Object.hasOwn(
        generateFixtureAuthsuTokens({ appOrigin, issuer: authsuOrigin }).responses,
        key,
      ),
    ),
    false,
  );
});
