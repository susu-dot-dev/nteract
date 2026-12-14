#!/usr/bin/env node
// @ts-check
// One-off: set a deployment's session keyring as a Worker secret. A deploy
// (scripts/deploy-cloudflare.mjs) never reads or changes secrets, so run this
// once per deployment, and again only to rotate (DEPLOYMENT.md, "Session key
// rotation", "On Cloudflare"). Rotation itself, which edits the keyring file,
// is scripts/session-keys.mjs; this script only puts a keyring file in as the
// Worker's secret.
//
//   node scripts/cloudflare-session-keys.mjs DEPLOYMENT_DIR --file KEYRING.json
//   node scripts/cloudflare-session-keys.mjs DEPLOYMENT_DIR --file KEYRING.json --generate
//
// DEPLOYMENT_DIR holds the Pages Worker's wrangler.jsonc, which names the
// Worker and account. `--file` names a keyring in the format session-keys.mjs
// writes and validates. With `--generate` the file must not exist; the script
// writes a new one-key keyring there (mode 0600) first. Workers secrets are
// write-only, so keep the file in the team's secret store. The script
// validates the keyring before it sends anything, refuses to replace a secret
// that is already set unless `--replace` is given (a new key signs every
// session out), and passes the value to Wrangler on stdin, never in an
// argument, and never prints it.
//
// The Worker must exist: run it after the first deploy. Until the secret is
// set the Worker answers every request with 500 server_misconfigured.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseWranglerFile } from "./deploy-cloudflare.mjs";
import { LEGACY_KID, parseKeyring, validateKeyring } from "./session-keys.mjs";
import { isRecord } from "./stage-artifacts.mjs";

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const wrangler = path.join(app, "node_modules/.bin/wrangler");
/** The Worker secret that holds the keyring (packages/session). */
export const SESSION_KEYS_VAR = "NOTEBOOK_CLOUD_APP_SESSION_KEYS";

/** A new one-key keyring, as the text to store. The key is 48 random bytes,
 * above the 32-byte floor, with `activated_at` set so `retire` can count the
 * overlap from it once the secret is put.
 * @param {Date} [now] */
export function generateKeyring(now = new Date()) {
  const keyring = validateKeyring({
    active: LEGACY_KID,
    keys: { [LEGACY_KID]: randomBytes(48).toString("base64url") },
    activated_at: { [LEGACY_KID]: now.toISOString() },
  });
  return JSON.stringify(keyring, null, 2) + "\n";
}

/** The Worker and account a deployment's Wrangler file names.
 * @param {string} directory */
export function targetOf(directory) {
  const file = path.join(directory, "wrangler.jsonc");
  const config = parseWranglerFile(readFileSync(file, "utf8"), "wrangler.jsonc");
  const { name, account_id: account } = config;
  if (typeof name !== "string" || !name) throw new Error("wrangler.jsonc needs the Worker's name");
  if (account !== undefined && typeof account !== "string")
    throw new Error("wrangler.jsonc account_id must be a string");
  return { name, account };
}

/** @param {string} name
 * @param {string | undefined} account */
function secretNames(name, account) {
  const out = execFileSync(wrangler, ["secret", "list", "--name", name, "--format", "json"], {
    cwd: app,
    encoding: "utf8",
    env: { ...process.env, ...(account && { CLOUDFLARE_ACCOUNT_ID: account }) },
  });
  /** @type {unknown} */
  const list = JSON.parse(out);
  if (!Array.isArray(list)) throw new Error("wrangler secret list did not answer with a list");
  return list.map((secret) => (isRecord(secret) ? secret.name : undefined));
}

/** @param {readonly string[]} argv */
export function main(argv) {
  const flags = new Set(["--generate", "--replace"]);
  const fileAt = argv.indexOf("--file");
  const file = fileAt === -1 ? undefined : argv[fileAt + 1];
  const rest = argv.filter((arg, i) => !flags.has(arg) && arg !== "--file" && i !== fileAt + 1);
  if (rest.length !== 1 || !file)
    throw new Error(
      "Usage: cloudflare-session-keys.mjs DEPLOYMENT_DIR --file KEYRING.json [--generate] [--replace]",
    );
  const { name, account } = targetOf(path.resolve(rest[0]));
  const target = path.resolve(file);
  if (argv.includes("--generate")) {
    if (existsSync(target)) throw new Error(`${target} exists; refusing to overwrite a keyring`);
    writeFileSync(target, generateKeyring(), { mode: 0o600, flag: "wx" });
    console.log(`Wrote a new keyring to ${target}. Keep a copy in the secret store.`);
  }
  const keyring = readFileSync(target, "utf8");
  parseKeyring(keyring);

  if (!argv.includes("--replace") && secretNames(name, account).includes(SESSION_KEYS_VAR))
    throw new Error(`${SESSION_KEYS_VAR} is already set on ${name}; pass --replace to rotate it`);

  execFileSync(wrangler, ["secret", "put", SESSION_KEYS_VAR, "--name", name], {
    cwd: app,
    input: keyring,
    stdio: ["pipe", "inherit", "inherit"],
    env: { ...process.env, ...(account && { CLOUDFLARE_ACCOUNT_ID: account }) },
  });
  console.log(`Set ${SESSION_KEYS_VAR} on ${name}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
