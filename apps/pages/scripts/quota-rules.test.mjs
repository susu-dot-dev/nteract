import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import * as pageQuota from "../worker/page-quota.ts";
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

/** A migrated quota table in real SQLite. */
async function quotaDb(t) {
  const db = sqliteD1(t, "quota-rules-").open();
  await pageQuota.migrateQuotaRules(db);
  return db;
}

/** Run printed SQL as one transaction and return every row, as D1 tooling
 * that streams all statements' rows would. */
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

/** Run the script and capture what it prints. */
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

/** The SQL under `-- name` in printed output, through its last ";". */
function section(text, name) {
  const match = new RegExp(`^-- ${name}\\n([^]*?;)\\n(?:\\n|$)`, "m").exec(text);
  assert.ok(match, `no ${name} section in:\n${text}`);
  return match[1] + "\n";
}

const decodeHex = (sql) =>
  [...sql.matchAll(/X'([0-9a-f]*)'/g)].map(([, hex]) => Buffer.from(hex, "hex").toString("utf8"));

// --- Normalization parity ----------------------------------------------------

test("the Worker and the script share one normalization and one limit check", () => {
  for (const name of ["normalizeRuleMatch", "validPageLimit", "MAX_PAGE_QUOTA", "QUOTA_RULE_LIMIT"])
    assert.equal(pageQuota[name], shared[name], name);
  const maxVersion = Math.max(...pageQuota.QUOTA_MIGRATIONS.map((m) => m.version));
  assert.equal(QUOTA_SCHEMA_VERSION, maxVersion);
  assert.equal(RULE_CACHE_MINUTES * 60_000, pageQuota.pageQuotaBounds.rulesMs);
});

test("the script stores each value as the Worker's normalization reads it", () => {
  const inputs = [
    ["principal", "user:issuer:CaseSensitive"],
    ["principal", "user:issuer:O'Brien+Pages"],
    ["principal", "user:issuer:zoë"],
    ["principal", "user without namespace"],
    ["principal", " user:issuer:trimmed "],
    ["principal", "user:issuer:a\nb"],
    ["principal", `user:${"a".repeat(508)}`],
  ];
  for (const [kind, input] of inputs) {
    const expected = pageQuota.normalizeRuleMatch(kind, input);
    if (expected === null) assert.throws(() => parseRule(kind, input), UsageError, input);
    else assert.deepEqual(parseRule(kind, input), { kind, value: expected }, input);
  }
  for (const [kind, input] of [
    ["email", "Someone@Example.com"],
    ["domain", "Anaconda.COM"],
  ]) {
    assert.equal(pageQuota.normalizeRuleMatch(kind, input), null, `${kind}:${input}`);
    assert.throws(() => parseRule(kind, input), /Use a principal rule\. Unknown kind:/, input);
  }
});

test("a rule the script prints is the rule the Worker resolves", async (t) => {
  const db = await quotaDb(t);
  const set = (...argv) => {
    const result = run(["set", ...argv]);
    assert.equal(result.code, 0, result.err);
    execute(db, section(result.text, "write"));
  };
  set("principal", "user:test:O'Brien+Pages", "251");
  set("principal", "user:test:zoë", "7");
  set("principal", "user:test:CaseSensitive", "1000");
  set("principal", "user:test:frozen", "0");
  const env = { DB: db };
  for (const [principal, expected] of [
    ["user:test:O'Brien+Pages", { limit: 251, source: "principal" }],
    ["user:test:o'brien+pages", { limit: 250, source: "default" }],
    ["user:test:zoë", { limit: 7, source: "principal" }],
    ["user:test:CaseSensitive", { limit: 1000, source: "principal" }],
    ["user:test:casesensitive", { limit: 250, source: "default" }],
    ["user:test:frozen", { limit: 0, source: "principal" }],
    ["user:test:someone", { limit: 250, source: "default" }],
  ])
    assert.deepEqual(
      await pageQuota.resolvePageQuota(env, { principal, credentialKind: "oauth" }, NOW),
      expected,
      principal,
    );
});

// --- SQL building -------------------------------------------------------------

test("values reach the SQL only as hex", (t) => {
  const tricky = [
    "o'brien@example.com",
    "note; DROP TABLE pages_quota_rules; --",
    "café ☕ 𝄞 '\"`$(x)",
    "line\nbreak\ttab\r\u0007",
    "",
  ];
  const { sqlite } = sqliteD1(t, "quota-hex-").open();
  for (const value of tricky) {
    const literal = hexText(value);
    assert.match(literal, /^CAST\(X'[0-9a-f]*' AS TEXT\)$/);
    assert.equal(sqlite.prepare(`SELECT ${literal} AS v, typeof(${literal}) AS t`).get().v, value);
    assert.equal(sqlite.prepare(`SELECT typeof(${literal}) AS t`).get().t, "text");
  }
  assert.throws(() => hexText("nul\0byte"), TypeError);
  assert.throws(() => hexText("lone \ud800 surrogate"), TypeError);
  assert.throws(() => hexText(42), TypeError);
});

test("statements carry only fixed literals, digits and hex", () => {
  const rule = { kind: "principal", value: "user:test:o'brien+x" };
  const note = 'it\'s; -- "quoted" ☕';
  const fixed = new Set([
    "'principal'",
    "'rule'",
    "'table'",
    "'schema'",
    "'count'",
    "'deleted'",
    "'pages_quota_rules'",
    "'pages_quota_schema'",
  ]);
  const sqls = [
    checkSql(rule),
    listSql(),
    getSql(rule),
    setSql({ rule, limit: 251, note, now: NOW }),
    setSql({ rule, limit: 0, note: null, now: NOW }),
    deleteSql(rule, [
      { match_kind: "principal", match_value: rule.value, updated_at: NOW },
      { match_kind: "principal", match_value: "user:test:O'Brien+X", updated_at: 1 },
    ]),
  ];
  for (const sql of sqls) {
    assert.ok(!/o'brien/i.test(sql) && !sql.includes("it's"), sql);
    for (const [literal] of sql.replaceAll(/X'[0-9a-f]*'/g, "X").matchAll(/'[^']*'/g))
      assert.ok(fixed.has(literal), `${literal} in ${sql}`);
    // Every statement ends in ";", the last one included.
    assert.ok(sql.endsWith(";\n"), sql);
    for (const statement of sql.split(/;\n/).filter((part) => part.trim()))
      assert.ok(!statement.includes(";"), statement);
  }
  const set = setSql({ rule, limit: 251, note, now: NOW });
  assert.deepEqual(decodeHex(set), [rule.value, note, rule.value]);
  assert.match(set, /FROM pages_quota_rules WHERE match_kind = 'principal' ORDER BY match_value/);
  assert.match(
    sqls.at(-1),
    new RegExp(
      `^DELETE FROM pages_quota_rules WHERE match_kind = 'principal' AND \\(\\(match_value = CAST\\(X'[0-9a-f]+' AS TEXT\\) AND updated_at = ${NOW}\\) OR \\(match_value = CAST\\(X'[0-9a-f]+' AS TEXT\\) AND updated_at = 1\\)\\);\n`,
    ),
  );
  assert.throws(() => deleteSql(rule, []), TypeError);
  assert.throws(
    () => deleteSql(rule, [{ match_kind: "domain", match_value: "x.io", updated_at: 1 }]),
    TypeError,
  );
  assert.throws(
    () => deleteSql(rule, [{ match_kind: "principal", match_value: rule.value, updated_at: "1" }]),
    /no integer updated_at/,
  );
  assert.match(set, /DO UPDATE SET page_limit = excluded.page_limit/);
  assert.match(set, new RegExp(`, 251, CAST\\(X'[0-9a-f]+' AS TEXT\\), ${NOW}\n`));
  for (const limit of [-1, 1.5, 10_001, "5", NaN])
    assert.throws(() => setSql({ rule, limit, now: NOW }), TypeError, String(limit));
  assert.throws(() => setSql({ rule, limit: 1, now: 0 }), TypeError);
  for (const kind of ["phone", "email", "domain"])
    assert.throws(() => getSql({ kind, value: "x" }), TypeError, kind);
});

test("the SQL runs on the real schema: upsert, the rule cap and delete", async (t) => {
  const db = await quotaDb(t);
  const rows = (sql) => execute(db, sql);
  const rule = { kind: "principal", value: "user:test:o'brien" };
  const note = "café; DROP TABLE x; --";
  assert.deepEqual(rows(checkSql(rule)), [
    { r: "table", name: "pages_quota_rules" },
    { r: "table", name: "pages_quota_schema" },
    { r: "count", n: 0 },
    { r: "schema", version: 2 },
  ]);
  const row = (limit, rowNote, updated) => ({
    r: "rule",
    match_kind: "principal",
    match_value: rule.value,
    page_limit: limit,
    note: rowNote,
    updated_at: updated,
  });
  assert.deepEqual(rows(setSql({ rule, limit: 251, note, now: NOW })), [row(251, note, NOW)]);
  assert.deepEqual(rows(setSql({ rule, limit: 0, now: NOW + 2 })), [row(0, null, NOW + 2)]);
  assert.deepEqual(rows(getSql(rule)), [row(0, null, NOW + 2)]);
  assert.deepEqual(rows(listSql()), [row(0, null, NOW + 2)]);
  // The delete is fenced by updated_at: a stale fence deletes nothing.
  const stale = { match_kind: "principal", match_value: rule.value, updated_at: NOW };
  assert.deepEqual(rows(deleteSql(rule, [stale])), [{ r: "deleted", n: 0 }, row(0, null, NOW + 2)]);
  const fresh = { ...stale, updated_at: NOW + 2 };
  assert.deepEqual(rows(deleteSql(rule, [fresh])), [{ r: "deleted", n: 1 }]);
  assert.deepEqual(rows(deleteSql(rule, [fresh])), [{ r: "deleted", n: 0 }]);

  // At QUOTA_RULE_LIMIT rows a new rule is refused, and an existing one still updates.
  const insert = db.sqlite.prepare(
    "INSERT INTO pages_quota_rules (match_kind, match_value, page_limit, updated_at) VALUES ('principal', ?, 1, 1)",
  );
  for (let i = 0; i < shared.QUOTA_RULE_LIMIT; i++) insert.run(`user:test:p${i}`);
  const afterCap = rows(setSql({ rule, limit: 9, now: NOW }));
  assert.equal(afterCap.length, shared.QUOTA_RULE_LIMIT);
  assert.equal(
    afterCap.find((r) => r.match_value === rule.value),
    undefined,
  );
  const existing = { kind: "principal", value: "user:test:p0" };
  const updated = rows(setSql({ rule: existing, limit: 9, now: NOW }));
  assert.equal(updated.length, shared.QUOTA_RULE_LIMIT);
  assert.equal(updated.find((r) => r.match_value === "user:test:p0").page_limit, 9);
});

// --- Arguments ----------------------------------------------------------------

test("arguments are validated before anything is built", () => {
  assert.deepEqual(
    parseArgs(["set", "principal", "user:test:CaseSensitive", "251", "--note", "hi"]),
    {
      command: "set",
      rule: { kind: "principal", value: "user:test:CaseSensitive" },
      limit: 251,
      note: "hi",
    },
  );
  assert.deepEqual(parseArgs(["delete", "principal", "user:test:x", "--rows=rows.json"]), {
    command: "delete",
    rule: { kind: "principal", value: "user:test:x" },
    rows: "rows.json",
  });
  assert.deepEqual(parseArgs(["delete", "principal", "user:test:x"]), {
    command: "delete",
    rule: { kind: "principal", value: "user:test:x" },
  });
  assert.deepEqual(parseArgs(["check", "--help"]), { command: "help" });
  assert.equal(parseArgs(["get", "principal", "--", "-lead:user"]).rule.value, "-lead:user");
  assert.equal(parseLimit("0"), 0);
  assert.equal(parseLimit("10000"), 10_000);
  for (const limit of ["-1", "1e3", "12.5", " 5", "0x10", "+5", "", "10001", "ten", undefined])
    assert.throws(() => parseLimit(limit), UsageError, String(limit));
  for (const argv of [
    [],
    ["drop"],
    ["check", "extra"],
    ["get", "principal"],
    ["set", "principal", "user:test:a"],
    ["set", "phone", "555", "1"],
    ["set", "email", "a@example.com", "1"],
    ["set", "domain", "example.com", "1"],
    ["get", "email", "a@example.com"],
    ["delete", "domain", "example.com"],
    ["set", "principal", "not a principal", "1"],
    ["set", "principal", "missing-namespace", "1"],
    ["set", "principal", "user:test:a", "-1"],
    ["set", "principal", "user:test:a", "1", "--note", "x".repeat(201)],
    ["set", "principal", "user:test:a", "1", "--note", "nul\0"],
    ["set", "principal", "user:test:a", "1", "--rows", "rows.json"],
    ["get", "principal", "user:test:a", "--note", "x"],
    ["set", "principal", "user:test:a", "1", "--create-only"],
    ["delete", "principal", "user:test:a", "--rows="],
    ["delete", "principal", "user:test:a", "--rows"],
    ["list", "--sql", "SELECT 1"],
    ["list", "--create-only=yes"],
    ["list", "--target", "example"],
    ["list", "--dry-run"],
  ])
    assert.throws(() => parseArgs(argv), UsageError, JSON.stringify(argv));
  assert.equal(
    parseArgs(["set", "principal", "user:test:a", "1", "--note", "☕".repeat(200)]).note.length,
    200,
  );
});

test("a usage error prints the usage and exits 2", () => {
  const result = run(["set", "principal", "user:test:a"]);
  assert.equal(result.code, 2);
  assert.match(result.err, /set takes principal VALUE LIMIT\n\nUsage:/);
  for (const kind of ["email", "domain"]) {
    const rejected = run(["set", kind, kind === "email" ? "a@example.com" : "example.com", "1"]);
    assert.equal(rejected.code, 2);
    assert.match(rejected.err, new RegExp(`Use a principal rule\\. Unknown kind: "${kind}"`));
  }
  const help = run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.text, /^Usage:\n {2}node scripts\/quota-rules\.mjs check\n/);
});

// --- Printed output ---------------------------------------------------------------

test("read commands print one statement each", () => {
  assert.equal(run(["check"]).text, `-- check\n${checkSql().trimEnd()}`);
  assert.equal(run(["list"]).text, `-- list\n${listSql().trimEnd()}`);
  assert.equal(
    run(["get", "principal", "user:test:Lead"]).text,
    `-- get\n${getSql({ kind: "principal", value: "user:test:Lead" }).trimEnd()}`,
  );
});

test("set prints the preflight and the write apart, with the conditions between them", () => {
  const argv = ["set", "principal", "user:test:O'Brien", "251", "--note", "it's ☕"];
  const { code, text } = run(argv);
  assert.equal(code, 0);
  const args = parseArgs(argv);
  assert.equal(text, plan(args, NOW));
  assert.equal(
    text,
    [
      "-- preflight",
      checkSql(args.rule).trimEnd(),
      "",
      "-- write",
      setSql({ ...args, now: NOW }).trimEnd(),
      "",
      "Run the write only if the preflight shows:",
      "  - both pages_quota_rules and pages_quota_schema;",
      "  - schema version 2;",
      "  - fewer than 1000 rules, or a stored row for this rule.",
    ].join("\n"),
  );
  assert.ok(!text.includes("O'Brien") && !text.includes("it's"));
});

test("delete prints its preflight, and the fenced write once it has the preflight's rows", async (t) => {
  const db = await quotaDb(t);
  db.sqlite
    .exec(`INSERT INTO pages_quota_rules (match_kind, match_value, page_limit, updated_at) VALUES
    ('principal', 'user:test:x', 0, ${NOW}),
    ('principal', 'user:test:X', 7, ${NOW - 10}),
    ('principal', 'user:test:other', 9, 1)`);
  const env = { DB: db };
  const identity = {
    principal: "user:test:x",
    credentialKind: "oauth",
    actor: { id: "agent:authsu:fixture" },
    canWrite: true,
    expiresAt: NOW + 60_000,
  };
  assert.deepEqual(await pageQuota.resolvePageQuota(env, identity, NOW), {
    limit: 0,
    source: "principal",
  });
  pageQuota.resetPageQuotaCache(db);

  const first = run(["delete", "principal", "user:test:x"]);
  assert.equal(first.code, 0);
  const preflight = section(first.text, "preflight");
  assert.equal(preflight, checkSql({ kind: "principal", value: "user:test:x" }));
  assert.doesNotMatch(first.text, /-- write/);
  assert.match(first.text, /pass them with --rows FILE to print the delete\.$/);

  // The operator saves the preflight's rows. Both shapes D1 tooling prints are read.
  const stored = execute(db, preflight);
  for (const json of [
    JSON.stringify(stored),
    JSON.stringify([{ results: stored.slice(0, 3) }, { results: stored.slice(3) }]),
  ]) {
    const second = run(["delete", "principal", "user:test:x", "--rows", "rows.json"], {
      files: { "rows.json": json },
    });
    assert.equal(second.code, 0, second.err);
    assert.equal(section(second.text, "preflight"), preflight);
    assert.match(
      second.text,
      /The delete removes these stored rows:\n {2}principal\t"user:test:x"\t0\t[^\n]+\n\nRun the write only if the preflight shows:/,
    );
    assert.doesNotMatch(second.text, /user:test:X/);
    assert.doesNotMatch(second.text, /user:test:other/);
    // Only a set can add a row, so a delete's conditions leave the rule count out.
    assert.ok(second.text.endsWith("  - schema version 2."), second.text);
  }
  const write = section(
    run(["delete", "principal", "user:test:x", "--rows", "rows.json"], {
      files: { "rows.json": JSON.stringify(stored) },
    }).text,
    "write",
  );
  assert.deepEqual(execute(db, write).slice(0, 1), [{ r: "deleted", n: 1 }]);
  assert.deepEqual(
    db.rows("SELECT match_kind, match_value FROM pages_quota_rules ORDER BY match_value"),
    [
      { match_kind: "principal", match_value: "user:test:X" },
      { match_kind: "principal", match_value: "user:test:other" },
    ],
  );
  assert.deepEqual(await pageQuota.resolvePageQuota(env, identity, NOW), {
    limit: 250,
    source: "default",
  });
});

test("a delete with no matching rows prints nothing to write", () => {
  const { code, text } = run(["delete", "principal", "user:test:z", "--rows", "rows.json"], {
    files: {
      "rows.json": JSON.stringify([
        { r: "table", name: "pages_quota_rules" },
        {
          r: "rule",
          match_kind: "principal",
          match_value: "user:test:y",
          page_limit: 1,
          updated_at: 1,
        },
      ]),
    },
  });
  assert.equal(code, 0);
  assert.doesNotMatch(text, /-- write/);
  assert.match(
    text,
    /No principal rule for user:test:z is in the rows\. The delete has nothing to remove\.$/,
  );
});

test("a rows file that can't be read or isn't rows fails without printing", () => {
  for (const [files, message] of [
    [{}, /Can't read rows\.json/],
    [{ "rows.json": "not json" }, /not JSON/],
    [{ "rows.json": "{}" }, /JSON array/],
    [{ "rows.json": "[1]" }, /must be a JSON object/],
  ]) {
    const result = run(["delete", "principal", "user:test:x", "--rows", "rows.json"], { files });
    assert.equal(result.code, 1);
    assert.equal(result.text, "");
    assert.match(result.err, message);
  }
  const fence = run(["delete", "principal", "user:test:x", "--rows", "rows.json"], {
    files: {
      "rows.json": JSON.stringify([
        { match_kind: "principal", match_value: "user:test:x", updated_at: "1" },
      ]),
    },
  });
  assert.equal(fence.code, 1);
  assert.match(fence.err, /no integer updated_at/);
});

test("rows of other statements in the preflight's output are skipped", () => {
  const rule = {
    r: "rule",
    match_kind: "principal",
    match_value: "user:test:x",
    page_limit: 1,
    updated_at: 1,
  };
  assert.deepEqual(
    parseStoredRows(
      JSON.stringify([
        { r: "table", name: "pages_quota_rules" },
        { r: "count", n: 1 },
        { r: "schema", version: 2 },
        rule,
      ]),
    ),
    [rule],
  );
});
