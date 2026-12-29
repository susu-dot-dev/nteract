import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import * as orgQuota from "../worker/org-quota.ts";
import * as shared from "../worker/quota-rule-match.ts";
import {
  QUOTA_SCHEMA_VERSION,
  RULE_CACHE_MINUTES,
  UsageError,
  checkSql,
  deleteSql,
  getSql,
  hexText,
  listSql,
  main,
  parseArgs,
  parseLimit,
  parseRule,
  parseStoredRows,
  plan,
  setSql,
} from "./quota-rules.mjs";

const NOW = 1_800_000_000_000;

async function quotaDb(t) {
  const db = sqliteD1(t, "quota-rules-").open();
  await orgQuota.migrateOrgQuota(db);
  return db;
}

function execute(db, sql) {
  const rows = [];
  db.sqlite.exec("BEGIN");
  try {
    for (const statement of sql.split(/;\n/).filter((part) => part.trim()))
      for (const row of db.sqlite.prepare(statement).all()) rows.push({ ...row });
    db.sqlite.exec("COMMIT");
  } catch (error) {
    db.sqlite.exec("ROLLBACK");
    throw error;
  }
  return rows;
}

function run(argv, { files = {} } = {}) {
  const out = [];
  const err = [];
  const code = main(argv, {
    now: () => NOW,
    readFile: (file) => {
      if (!Object.hasOwn(files, file)) throw new Error("ENOENT");
      return files[file];
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });
  return { code, text: out.join("\n"), err: err.join("\n") };
}

function section(text, name) {
  const match = new RegExp(`^-- ${name}\\n([^]*?;)\\n(?:\\n|$)`, "m").exec(text);
  assert.ok(match, `no ${name} section in:\n${text}`);
  return match[1] + "\n";
}

test("the Worker and the script share one org normalization and limit check", () => {
  for (const name of ["normalizeOrgId", "validPageLimit", "MAX_PAGE_QUOTA", "QUOTA_RULE_LIMIT"])
    assert.equal(orgQuota[name], shared[name], name);
  const maxVersion = Math.max(...orgQuota.ORG_QUOTA_MIGRATIONS.map((m) => m.version));
  assert.equal(QUOTA_SCHEMA_VERSION, maxVersion);
  assert.equal(RULE_CACHE_MINUTES * 60_000, orgQuota.orgQuotaBounds.rulesMs);
});

test("parseRule accepts only org rules with valid org IDs", () => {
  assert.deepEqual(parseRule("org", "org_123"), { kind: "org", value: "org_123" });
  for (const [kind, value] of [
    ["principal", "user:authsu:alice"],
    ["email", "a@example.com"],
    ["org", ""],
    ["org", " org_123 "],
    ["org", "org\n123"],
    ["org", "a".repeat(257)],
  ])
    assert.throws(() => parseRule(kind, value), UsageError, `${kind} ${value}`);
});

test("parseLimit and hexText validate inputs", () => {
  assert.equal(parseLimit("0"), 0);
  assert.equal(parseLimit("250"), 250);
  assert.equal(parseLimit("10000"), 10000);
  for (const bad of ["", "-1", "10001", "ten", "1.5"])
    assert.throws(() => parseLimit(bad), UsageError, bad);
  assert.equal(hexText("org'--;"), `CAST(X'${Buffer.from("org'--;").toString("hex")}' AS TEXT)`);
});

test("check, list, get, set, and delete SQL execute cleanly against org_quota_rules", async (t) => {
  const db = await quotaDb(t);
  t.after(() => orgQuota.resetOrgQuotaCache(db));

  const checked = execute(db, checkSql());
  assert.deepEqual(
    checked.filter((r) => r.r === "table").map((r) => r.name),
    ["org_quota_accounts", "org_quota_rules", "org_quota_schema"],
  );
  assert.equal(checked.find((r) => r.r === "schema").version, 1);

  const rule = { kind: "org", value: "org-partner" };
  const setOut = execute(db, setSql({ rule, limit: 500, note: "design partner", now: NOW }));
  assert.equal(setOut[0].page_limit, 500);
  assert.equal(setOut[0].note, "design partner");
  assert.deepEqual(await orgQuota.resolveOrgPageQuota({ DB: db }, "org-partner", { now: NOW }), {
    ok: true,
    limit: 500,
    source: "org",
  });

  assert.equal(execute(db, getSql(rule))[0].org_id, "org-partner");
  assert.equal(execute(db, listSql()).length, 1);

  const delOut = execute(db, deleteSql(rule, setOut));
  assert.equal(delOut.find((r) => r.r === "deleted").n, 1);
  assert.equal(execute(db, listSql()).length, 0);
});

test("CLI prints preflight and write sections for set and delete", async (t) => {
  const db = await quotaDb(t);
  const help = run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.text, /org ORG_ID/);

  const setRes = run(["set", "org", "org-cli", "0", "--note", "paused"]);
  assert.equal(setRes.code, 0, setRes.err);
  assert.match(setRes.text, /org_quota_schema/);
  const rows = execute(db, section(setRes.text, "write"));
  assert.equal(rows[0].page_limit, 0);

  const preflight = run(["delete", "org", "org-cli"]);
  assert.equal(preflight.code, 0);
  assert.match(preflight.text, /--rows FILE/);

  const delRes = run(["delete", "org", "org-cli", "--rows", "rows.json"], {
    files: { "rows.json": JSON.stringify(rows) },
  });
  assert.equal(delRes.code, 0, delRes.err);
  const deleted = execute(db, section(delRes.text, "write"));
  assert.equal(deleted.find((r) => r.r === "deleted").n, 1);
});

test("parseArgs and parseStoredRows refuse invalid shapes", () => {
  assert.throws(() => parseArgs(["set", "principal", "user:a:b", "5"]), UsageError);
  assert.throws(() => parseArgs(["get", "org", "o1", "--note", "x"]), UsageError);
  assert.throws(() => parseStoredRows("not json"));
  assert.deepEqual(parseStoredRows(JSON.stringify([{ results: [{ r: "rule", org_id: "o1" }] }])), [
    { r: "rule", org_id: "o1" },
  ]);
  const planned = plan({ command: "check" }, NOW);
  assert.match(planned, /org_quota_rules/);
});
