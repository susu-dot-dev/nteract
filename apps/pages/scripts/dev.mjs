// @ts-check
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startLocalOutputFrame } from "./local-output-frame.mjs";
import { STATE_DIRECTORY, localWorkerd } from "./local-workerd.mjs";
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.PAGES_PORT || 9894);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid PAGES_PORT");
const hostname = process.env.PAGES_HOST || "localhost";
if (!["localhost", "127.0.0.1"].includes(hostname))
  throw new Error("PAGES_HOST must be localhost or 127.0.0.1");
const origin = `http://${hostname}:${port}`;
// Start a loopback authsu fixture unless PAGES_AUTHSU_URL points at a real one.
/** @type {{ origin: string, close: () => Promise<void> } | null} */
let localAuthsu = null;
let authsuClientSecret = process.env.PAGES_AUTHSU_CLIENT_SECRET || "";
if (!process.env.PAGES_AUTHSU_URL) {
  const fixturePath = "./fixtures/local-authsu.mjs";
  const fixture = /** @type {{
    APP_CLIENT_SECRET: string,
    startLocalAuthsu: (options: { appClientSecret: string, appOrigin: string, devUsers?: boolean }) => Promise<{
      origin: string,
      signIn: (account: { id: string, name: string, email: string, orgId: string }) => void,
      close: () => Promise<void>,
    }>,
  }} */ (await import(fixturePath));
  authsuClientSecret ||= fixture.APP_CLIENT_SECRET;
  const started = await fixture.startLocalAuthsu({
    appClientSecret: authsuClientSecret,
    appOrigin: origin,
    devUsers: true,
  });
  started.signIn({
    id: "dev-user",
    name: "Dev User",
    email: "dev@localhost",
    orgId: "dev-org",
  });
  localAuthsu = started;
}
const authsuUrl = process.env.PAGES_AUTHSU_URL || localAuthsu?.origin;
// The build serves its view libraries from this origin. When running on
// localhost without an explicit PAGES_OUTPUT_FRAME_URL, start a local
// loopback output-frame host on 127.0.0.1 so Vega-Lite and module views work
// out of the box.
const localOutputFrame =
  !process.env.PAGES_OUTPUT_FRAME_URL && hostname === "localhost"
    ? await startLocalOutputFrame(origin)
    : null;
const configuredFrameUrl = process.env.PAGES_OUTPUT_FRAME_URL
  ? new URL(process.env.PAGES_OUTPUT_FRAME_URL).href
  : localOutputFrame?.url;
// Sessions survive a restart, so the secret does too.
const secretFile = path.join(app, "dist/.dev.vars");
let secret;
try {
  secret = (await readFile(secretFile, "utf8")).match(
    /NOTEBOOK_CLOUD_APP_SESSION_SECRET=(.+)/,
  )?.[1];
} catch {}
secret ||= randomBytes(32).toString("hex");
await writeFile(secretFile, `NOTEBOOK_CLOUD_APP_SESSION_SECRET=${secret}\n`, { mode: 0o600 });
/** @type {Record<string, string>} */
const vars = {
  NOTEBOOK_CLOUD_APP_SESSION_SECRET: secret,
  NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
  PAGES_CATALOG_INDEX: process.env.PAGES_CATALOG_INDEX ?? "1",
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  PAGES_AUTHSU_URL: authsuUrl ?? "",
  PAGES_AUTHSU_CLIENT_SECRET: authsuClientSecret,
  PAGES_AUTHSU_PRINCIPAL_NAMESPACE:
    process.env.PAGES_AUTHSU_PRINCIPAL_NAMESPACE || "pages-next-local",
};
if (configuredFrameUrl) vars.PAGES_OUTPUT_FRAME_URL = configuredFrameUrl;
if (process.env.PAGES_E2E_ONLY === "true") vars.PAGES_E2E_ONLY = "true";
for (const key of [
  // Body-text search (worker/search-gate.ts) is on unless this says otherwise:
  // `false` turns it off.
  "PAGES_SEARCH_INDEX",
  "PAGES_ACCOUNT_LINKS",
  "PAGES_AUTHSU_URL",
  "PAGES_AUTHSU_CLIENT_SECRET",
  "PAGES_AUTHSU_ADMIN_API_KEY",
  "PAGES_AUTHSU_RESOURCE",
  "PAGES_AUTHSU_PRINCIPAL_NAMESPACE",
  "PAGES_SIGNED_OUT_HOME",
  "PAGES_BRAND_NAME",
]) {
  const value = process.env[key];
  if (value) vars[key] = value;
}
const host = await localWorkerd({ project: path.join(app, "dist"), port, vars });
console.log(
  `Pages: ${origin}. Signs in with ${localAuthsu ? "local authsu fixture" : "authsu"} at ${authsuUrl}. State persists under dist/${STATE_DIRECTORY}.`,
);
const child = spawn(host.command, host.args, { cwd: app, env: host.env, stdio: "inherit" });
for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM"]))
  process.on(signal, () => child.kill(signal));
child.on("exit", async (code) => {
  await localOutputFrame?.close();
  await localAuthsu?.close();
  process.exit(code ?? 1);
});
