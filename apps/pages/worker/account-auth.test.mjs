import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { handleAccountAuth } from "./account-auth.ts";
import { browserSession } from "./browser-session-fixture.mjs";

class SqliteD1 {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
  }
  prepare(sql) {
    const build = (values = []) => ({
      bind: (...next) => build(next),
      first: async () => this.sqlite.prepare(sql).get(...values) ?? null,
      all: async () => ({ success: true, results: this.sqlite.prepare(sql).all(...values) }),
      run: async () => ({
        success: true,
        meta: { changes: Number(this.sqlite.prepare(sql).run(...values).changes) },
      }),
    });
    return build();
  }
  async batch(statements) {
    const out = [];
    for (const stmt of statements) out.push(await stmt.run());
    return out;
  }
}

test("handleAccountAuth returns null for removed legacy grant routes", async () => {
  const env = {
    DB: new SqliteD1(),
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "a".repeat(64),
  };
  const grants = await handleAccountAuth(new Request("https://pages.example/api/auth/grants"), env);
  assert.equal(grants, null);
  const revoke = await handleAccountAuth(
    new Request("https://pages.example/api/auth/grants/g1/revoke", { method: "POST" }),
    env,
  );
  assert.equal(revoke, null);
});

test("handleAccountAuth revokes browser sessions on POST /api/auth/logout-all", async () => {
  const env = {
    DB: new SqliteD1(),
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://pages.example",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "a".repeat(64),
  };
  const headers = await browserSession(env, "user:alice", {
    origin: "https://pages.example",
    displayName: "Alice",
  });
  const response = await handleAccountAuth(
    new Request("https://pages.example/api/auth/logout-all", {
      method: "POST",
      headers,
    }),
    env,
  );
  assert.equal(response?.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.agents, undefined);
  assert.ok(body.sessions >= 1);
});
