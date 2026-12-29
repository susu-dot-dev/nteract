#!/usr/bin/env node
// @ts-check
// Print the SQL that reads or changes organization Page quota rules
// (`org_quota_rules` in a deployment's auth D1, the Worker's DB binding). The
// operator runs it with that deployment's own D1 tooling. See "Page quotas" in
// DEPLOYMENT.md.
//
// The SQL is built here from validated values. No argument reaches the SQL
// text: organization IDs and notes travel as hex literals, limits as digits.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { QUOTA_RULE_LIMIT, normalizeOrgId, validPageLimit } from "../worker/quota-rule-match.ts";

/** The newest `org_quota_schema` version this script knows: the last entry
 * of ORG_QUOTA_MIGRATIONS in worker/org-quota.ts. */
export const QUOTA_SCHEMA_VERSION = 1;
export const NOTE_LIMIT = 500;
/** orgQuotaBounds.rulesMs in worker/org-quota.ts. */
export const RULE_CACHE_MINUTES = 5;
/** The most rows a scan reads. The Worker reads at most QUOTA_RULE_LIMIT. */
export const SCAN_LIMIT = 10_000;

export const USAGE = `Usage:
  node scripts/quota-rules.mjs check
  node scripts/quota-rules.mjs list
  node scripts/quota-rules.mjs get    org ORG_ID
  node scripts/quota-rules.mjs set    org ORG_ID LIMIT [--note TEXT]
  node scripts/quota-rules.mjs delete org ORG_ID [--rows FILE]

Prints SQL for the deployment's auth D1 (the Worker's DB binding). Nothing
runs: execute it with the deployment's own D1 tooling.

Options:
  --note TEXT       set: a note stored with the rule (at most ${NOTE_LIMIT} characters)
  --rows FILE       delete: the rows the preflight returned, as JSON. Without
                    it, delete prints only the preflight

LIMIT is a whole number from 0 to 10000. 0 pauses Page creation for the org.
Changes take effect within ${RULE_CACHE_MINUTES} minutes.`;

export class UsageError extends Error {
  /** @override */
  name = "UsageError";
}
export class QuotaRulesError extends Error {
  /** @override */
  name = "QuotaRulesError";
}

/** @typedef {{ kind: "org"; value: string }} Rule
 * @typedef {Record<string, unknown>} StoredRow
 * @typedef {{command: "help" | "list" | "check"} | {command: "get"; rule: Rule} |
 *   {command: "set"; rule: Rule; limit: number; note: string | null} |
 *   {command: "delete"; rule: Rule; rows?: string}} Arguments
 */

const COMMANDS = Object.freeze({ check: 0, list: 0, get: 2, set: 3, delete: 2 });
/** @param {string} value @returns {value is keyof typeof COMMANDS} */
const isCommand = (value) => Object.hasOwn(COMMANDS, value);
/** @param {unknown} value @returns {value is number} */
const isInteger = (value) => Number.isSafeInteger(value);
/** @param {unknown} value @returns {value is StoredRow} */
const isRow = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const FLAGS = new Set(["--help", "-h"]);
const VALUED = new Set(["--note", "--rows"]);

/** A rule match from the command line, normalized as the Worker compares it.
 * @param {string | undefined} kind
 * @param {unknown} value
 * @returns {Rule}
 */
export function parseRule(kind, value) {
  if (kind !== "org")
    throw new UsageError(`Use an org rule. Unknown kind: ${JSON.stringify(kind)}`);
  if (typeof value !== "string" || !value.isWellFormed())
    throw new UsageError("The org ID is not well-formed text");
  const normalized = normalizeOrgId(value);
  if (!normalized)
    throw new UsageError(
      `${JSON.stringify(value)} is not a valid org ID, so no organization could ever match it`,
    );
  return { kind: "org", value: normalized };
}

/** @param {string | undefined} text */
export function parseLimit(text) {
  const limit = /^\d{1,6}$/.test(text ?? "") ? Number(text) : NaN;
  if (!validPageLimit(limit))
    throw new UsageError(
      `The limit is a whole number from 0 to 10000, not ${JSON.stringify(text ?? "")}`,
    );
  return limit;
}

/** @param {string | undefined} text */
export function parseNote(text) {
  if (text === undefined || text === "") return null;
  if (!text.isWellFormed() || text.includes("\0"))
    throw new UsageError("The note must be well-formed text without NUL characters");
  if ([...text].length > NOTE_LIMIT)
    throw new UsageError(`The note is longer than ${NOTE_LIMIT} characters`);
  return text;
}

/** @param {readonly string[]} argv
 * @returns {Arguments} */
export function parseArgs(argv) {
  let note;
  let rows;
  const positional = [];
  const args = argv.values();
  for (const arg of args) {
    if (arg === "--") {
      positional.push(...args);
      break;
    }
    if (!arg.startsWith("-")) {
      positional.push(arg);
      continue;
    }
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = equals === -1 ? arg : arg.slice(0, equals);
    let value;
    if (VALUED.has(name)) {
      if (equals !== -1) value = arg.slice(equals + 1);
      else {
        const next = args.next();
        if (next.done) throw new UsageError(`${name} needs a value`);
        value = next.value;
      }
    } else if (!FLAGS.has(name) || equals !== -1) {
      throw new UsageError(`Unknown option ${arg}`);
    }
    if (name === "--help" || name === "-h") return { command: "help" };
    if (name === "--note") note = value;
    else if (name === "--rows") rows = value;
  }
  const [command, ...rest] = positional;
  if (!command) throw new UsageError("Name a command: check, list, get, set or delete");
  if (!isCommand(command)) throw new UsageError(`Unknown command ${command}`);
  if (rest.length !== COMMANDS[command])
    throw new UsageError(
      COMMANDS[command]
        ? `${command} takes org ORG_ID${command === "set" ? " LIMIT" : ""}`
        : `${command} takes no arguments`,
    );
  if (command !== "set" && note !== undefined) throw new UsageError("--note applies only to set");
  if (command !== "delete" && rows !== undefined)
    throw new UsageError("--rows applies only to delete");
  if (command === "check" || command === "list") return { command };
  const rule = parseRule(rest[0], rest[1]);
  if (command === "set")
    return { command, rule, limit: parseLimit(rest[2]), note: parseNote(note) };
  if (command === "delete" && rows !== undefined) {
    if (!rows) throw new UsageError("--rows needs a file");
    return { command, rule, rows };
  }
  return { command, rule };
}

// --- SQL --------------------------------------------------------------------

const COLUMNS = "org_id, page_limit, note, updated_at";

/** A TEXT literal whose SQL carries only hex digits.
 * @param {unknown} value
 */
export function hexText(value) {
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0"))
    throw new TypeError("hexText takes well-formed text without NUL");
  return `CAST(X'${Buffer.from(value, "utf8").toString("hex")}' AS TEXT)`;
}

/** @param {Rule} rule */
const whereRule = ({ value }) => `org_id = ${hexText(value)}`;

/** Read stored row(s) for `rule`.
 * @param {Rule} rule
 */
const selectRule = (rule) =>
  `SELECT 'rule' AS r, ${COLUMNS} FROM org_quota_rules WHERE ${whereRule(rule)} ORDER BY org_id LIMIT ${SCAN_LIMIT + 1};`;

/** @param {...string} lines */
const statements = (...lines) => lines.join("\n") + "\n";

/** Quota tables, schema version, and rule count; with `rule`, the matching row.
 * @param {Rule} [rule]
 */
export function checkSql(rule) {
  return statements(
    "SELECT 'table' AS r, name FROM sqlite_master WHERE type = 'table' AND name IN ('org_quota_accounts', 'org_quota_rules', 'org_quota_schema') ORDER BY name;",
    "SELECT 'count' AS r, count(*) AS n FROM org_quota_rules;",
    "SELECT 'schema' AS r, max(version) AS version FROM org_quota_schema;",
    ...(rule ? [selectRule(rule)] : []),
  );
}

export function listSql() {
  return statements(
    `SELECT 'rule' AS r, ${COLUMNS} FROM org_quota_rules ORDER BY org_id LIMIT ${QUOTA_RULE_LIMIT + 1};`,
  );
}

/** @param {Rule} rule */
export const getSql = (rule) => statements(selectRule(rule));

/** Upsert one organization rule and read it back in the same transaction.
 * @param {{rule: Rule; limit: number; note?: string | null; now: number}} input
 */
export function setSql({ rule, limit, note = null, now }) {
  if (!validPageLimit(limit)) throw new TypeError("Invalid page limit");
  if (!Number.isSafeInteger(now) || now <= 0) throw new TypeError("Invalid timestamp");
  return statements(
    `INSERT INTO org_quota_rules (${COLUMNS})`,
    `SELECT ${hexText(rule.value)}, ${limit}, ${note === null ? "NULL" : hexText(note)}, ${now}`,
    `WHERE (SELECT count(*) FROM org_quota_rules) < ${QUOTA_RULE_LIMIT} OR EXISTS (SELECT 1 FROM org_quota_rules WHERE ${whereRule(rule)})`,
    "ON CONFLICT (org_id) DO UPDATE SET page_limit = excluded.page_limit, note = excluded.note, updated_at = excluded.updated_at;",
    selectRule(rule),
  );
}

/** Delete exactly the stored `rows` (from matchingRows), fenced by `updated_at`.
 * @param {Rule} rule
 * @param {StoredRow[]} rows
 */
export function deleteSql(rule, rows) {
  if (!rows?.length) throw new TypeError("deleteSql needs the stored rows to delete");
  const fences = rows.map((row) => {
    if (typeof row.org_id !== "string") throw new TypeError("deleteSql takes org_quota_rules rows");
    if (!isInteger(row.updated_at))
      throw new QuotaRulesError(
        `The row stored as ${JSON.stringify(row.org_id)} has no integer updated_at, so it can't be deleted safely; fix it by hand`,
      );
    return `(org_id = ${hexText(row.org_id)} AND updated_at = ${row.updated_at})`;
  });
  return statements(
    `DELETE FROM org_quota_rules WHERE ${fences.join(" OR ")};`,
    "SELECT 'deleted' AS r, changes() AS n;",
    selectRule(rule),
  );
}

/** Stored rows matching `rule`.
 * @param {StoredRow[]} rows
 * @param {Rule} rule
 */
export function matchingRows(rows, rule) {
  return rows
    .filter((row) => normalizeOrgId(row.org_id) === rule.value)
    .sort((a, b) => Number(a.updated_at ?? 0) - Number(b.updated_at ?? 0));
}

/** The effective row, or null.
 * @param {StoredRow[]} matches
 */
export function effectiveRow(matches) {
  return matches.findLast((row) => isInteger(row.page_limit) && row.page_limit >= 0) ?? null;
}

// --- Output -----------------------------------------------------------------

/** @param {Rule} rule */
const describe = ({ value }) => `org rule for ${value}`;

/** One stored row.
 * @param {StoredRow} row
 * @param {{shadowed?: boolean}} [options]
 */
export function formatRule(row, { shadowed = false } = {}) {
  const note = row.note === null || row.note === undefined ? "" : `  note: ${row.note}`;
  const at = isInteger(row.updated_at) ? new Date(row.updated_at).toISOString() : "?";
  const normalized = normalizeOrgId(row.org_id);
  const flags = [];
  if (normalized === null) flags.push("never matches");
  if (shadowed) flags.push("shadowed by a newer row");
  const caveat = flags.length ? `  (${flags.join("; ")})` : "";
  return `org\t${JSON.stringify(row.org_id)}\t${row.page_limit}\t${at}${note}${caveat}`;
}

/** @param {StoredRow[]} matches */
function formatMatches(matches) {
  const winner = effectiveRow(matches);
  return matches.map((row) => formatRule(row, { shadowed: matches.length > 1 && row !== winner }));
}

/** Rows from the preflight's output: a JSON array of rows, or of result sets.
 * @param {string} text
 * @returns {StoredRow[]}
 */
export function parseStoredRows(text) {
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new QuotaRulesError("The rows file is not JSON");
  }
  if (!Array.isArray(value))
    throw new QuotaRulesError("The rows file holds a JSON array of rows or of result sets");
  /** @type {unknown[]} */
  const rows = value.flatMap((entry) =>
    isRow(entry) && Array.isArray(entry.results) ? entry.results : [entry],
  );
  if (!rows.every(isRow))
    throw new QuotaRulesError("Each row in the rows file must be a JSON object");
  const rules = rows.filter((row) => row.r === "rule" || row.org_id !== undefined);
  if (rules.length > SCAN_LIMIT)
    throw new QuotaRulesError(
      `More than ${SCAN_LIMIT} stored rules: too many to search safely. Trim the table by hand.`,
    );
  return rules;
}

/** What the preflight must show before the write runs.
 * @param {Extract<Arguments, {command: "set" | "delete"}>} args
 */
function preflightConditions({ command }) {
  return [
    "Run the write only if the preflight shows:",
    "  - org_quota_accounts, org_quota_rules and org_quota_schema;",
    `  - schema version ${QUOTA_SCHEMA_VERSION}${command === "set" ? ";" : "."}`,
    ...(command === "set"
      ? [`  - fewer than ${QUOTA_RULE_LIMIT} rules, or a stored row for this org.`]
      : []),
  ];
}

/** @param {Arguments} args
 * @param {number} now
 * @param {StoredRow[]} [stored]
 */
export function plan(args, now, stored) {
  const { command } = args;
  /** @type {[string, string][]} */
  const sections = [];
  const notes = [];
  if (command === "check") sections.push(["check", checkSql()]);
  if (command === "list") sections.push(["list", listSql()]);
  if (command === "get") sections.push(["get", getSql(args.rule)]);
  if (command === "set") {
    const { rule, limit, note } = args;
    sections.push(["preflight", checkSql(rule)], ["write", setSql({ rule, limit, note, now })]);
    notes.push(...preflightConditions(args));
  }
  if (command === "delete") {
    const { rule } = args;
    sections.push(["preflight", checkSql(rule)]);
    const matches = stored && matchingRows(stored, rule);
    if (!matches)
      notes.push(
        "Run the preflight, save its rows as JSON, and pass them with --rows FILE to print the delete.",
      );
    else if (!matches.length)
      notes.push(`No ${describe(rule)} is in the rows. The delete has nothing to remove.`);
    else {
      sections.push(["write", deleteSql(rule, matches)]);
      notes.push(
        "The delete removes these stored rows:",
        ...formatMatches(matches).map((line) => `  ${line}`),
        "",
        ...preflightConditions(args),
      );
    }
  }
  return [...sections.flatMap(([name, sql]) => [`-- ${name}`, sql.trimEnd(), ""]), ...notes]
    .join("\n")
    .trimEnd();
}

/** @param {string} file
 * @param {(file: string) => string} readFile */
function readRows(file, readFile) {
  let text;
  try {
    text = readFile(file);
  } catch (error) {
    throw new QuotaRulesError(
      `Can't read ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseStoredRows(text);
}

/** @param {readonly string[]} argv
 * @param {{now?: () => number; readFile?: (file: string) => string; out?: (text: string) => void; err?: (text: string) => void}} [options] */
export function main(
  argv,
  {
    now = Date.now,
    readFile = (file) => readFileSync(file, "utf8"),
    out = console.log,
    err = console.error,
  } = {},
) {
  try {
    const args = parseArgs(argv);
    if (args.command === "help") {
      out(USAGE);
      return 0;
    }
    const stored =
      args.command === "delete" && args.rows !== undefined
        ? readRows(args.rows, readFile)
        : undefined;
    out(plan(args, now(), stored));
    return 0;
  } catch (error) {
    if (!(error instanceof UsageError || error instanceof QuotaRulesError)) throw error;
    err(error.message);
    if (error instanceof QuotaRulesError) return 1;
    err(`\n${USAGE}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main(process.argv.slice(2));
