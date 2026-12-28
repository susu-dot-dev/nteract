// Shared Playwright + local-OIDC + JSON-RPC MCP + host-restart IPC helpers for
// local-sharing-e2e smoke scripts.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";

import type { Browser, BrowserContextOptions, BrowserType, Page } from "@playwright/test";

export function localSmokeOrigin(origin: string | undefined) {
  assert.ok(origin, "PAGES_ORIGIN must be set");
  const parsed = new URL(origin);
  assert.equal(parsed.origin, origin);
  assert.equal(parsed.hostname, "localhost");
  assert.equal(parsed.protocol, "http:");
  return origin;
}

export const LOCAL_ONLY_BROWSER_ARGS = Object.freeze([
  "--no-proxy-server",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
]);

export async function smokeOutput(defaultOutput?: string) {
  const output = process.env.PAGES_SCREENSHOTS || defaultOutput;
  assert.ok(output, "PAGES_SCREENSHOTS must be set");
  await mkdir(output, { recursive: true });
  return output;
}

/**
 * Parse and validate `PAGES_ORIGIN`, `PAGES_SCREENSHOTS`, and optional
 * `PAGES_E2E_KEY_FILE` for a local smoke script.
 */
export async function smokeEnv({
  defaultOrigin = "http://localhost:9894",
  defaultOutput,
  requireOrigin = false,
  requireKeys = false,
  keyHint = "Run through local-sharing-e2e.mjs for fixture API keys",
}: {
  defaultOrigin?: string;
  defaultOutput?: string;
  requireOrigin?: boolean;
  requireKeys?: boolean;
  keyHint?: string;
} = {}) {
  const origin = requireOrigin
    ? process.env.PAGES_ORIGIN
    : process.env.PAGES_ORIGIN || defaultOrigin;
  const localOrigin = localSmokeOrigin(origin);

  const keyFile = process.env.PAGES_E2E_KEY_FILE;
  if (requireKeys) assert.ok(keyFile, keyHint);
  const keys = keyFile ? JSON.parse(await readFile(keyFile, "utf8")) : null;

  return { origin: localOrigin, output: await smokeOutput(defaultOutput), keys };
}

/**
 * Launch headless Chromium, optionally pinning DNS to loopback only so a missed
 * route can never reach the public network.
 */
export async function launchSmokeBrowser({
  isolateNetwork = false,
  engine,
  ...options
}: {
  isolateNetwork?: boolean;
  engine?: BrowserType;
} & NonNullable<Parameters<BrowserType["launch"]>[0]> = {}) {
  const browserType = engine ?? (await import("@playwright/test")).chromium;
  return browserType.launch({
    headless: true,
    ...options,
    ...(isolateNetwork ? { args: [...(options.args ?? []), ...LOCAL_ONLY_BROWSER_ARGS] } : {}),
  });
}

/**
 * Issue a same-origin JSON request from inside a signed-in browser tab.
 */
export async function api(
  page: Page,
  urlPath: string,
  body?: unknown,
  { headers = {} }: { headers?: Record<string, string> } = {},
) {
  return page.evaluate(
    async ({ path, body: payload, headers: extra }) => {
      const response = await fetch(path, {
        method: payload === undefined ? "GET" : "POST",
        headers: { "Content-Type": "application/json", ...extra },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      return { status: response.status, body: await response.json() };
    },
    { path: urlPath, body, headers },
  );
}

/**
 * Invoke one `/api/tools` operation with a signed-in browser tab's session.
 */
export function tool(page: Page, operation: string, args: Record<string, unknown> = {}) {
  return api(page, "/api/tools", { operation, arguments: args });
}

/**
 * Create a JSON-RPC `tools/call` caller over `POST ${origin}/mcp` using the
 * local fixture API keys.
 */
export function createMcpClient({
  origin,
  keys,
  driver = "E2E agent",
  timeout = 30000,
}: {
  origin: string;
  keys: Record<string, string> | null;
  driver?: string;
  timeout?: number;
}) {
  return async function mcp(who: string, operation: string, args: Record<string, unknown> = {}) {
    assert.ok(keys?.[who], `Missing fixture API key for ${who}`);
    const response = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${keys[who]}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-Pages-Driver": driver,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tools/call",
        params: { name: operation, arguments: args },
      }),
      signal: AbortSignal.timeout(timeout),
    });
    const parsed = await response.json();
    assert.equal(response.status, 200, JSON.stringify(parsed));
    const result = parsed.result;
    return {
      isError: result?.isError === true,
      body: JSON.parse(result.content[0].text),
    };
  };
}

/**
 * An init script that opens the library as a list in a browser that has not
 * chosen a display. Smokes that read list rows and columns use it; the grid
 * is the default, and a toggle the smoke makes still sticks.
 */
export function keepListView() {
  try {
    if (!localStorage.getItem("nteract.pages.view"))
      localStorage.setItem("nteract.pages.view", "list");
  } catch {
    // Storage can be blocked on an opaque origin before the first navigation.
  }
}

/**
 * Start a browser context with the left rail hidden, for steps that read what
 * the rail replaces at a wide window: a Project's Pages line and the Project
 * breadcrumb. Add with `context.addInitScript`. A toggle the smoke makes
 * still sticks.
 */
export function hideRail() {
  try {
    if (!localStorage.getItem("nteract.pages.rail"))
      localStorage.setItem("nteract.pages.rail", "hidden");
  } catch {
    // Storage can be blocked on an opaque origin before the first navigation.
  }
}

/**
 * Sign a fresh browser context into the local OIDC issuer as `email` and wait
 * until the Pages library shell is ready.
 */
export async function signIn(
  browser: Browser,
  origin: string,
  email: string,
  {
    viewport = { width: 1280, height: 900 },
    contextOptions = {},
    initScripts = [],
    onPage,
    onError,
    acceptDialogs = false,
    timeout = 60000,
  }: {
    viewport?: BrowserContextOptions["viewport"];
    contextOptions?: BrowserContextOptions;
    initScripts?: Array<() => unknown>;
    onPage?: (page: Page) => void;
    onError?: (error: Error) => void;
    acceptDialogs?: boolean;
    timeout?: number;
  } = {},
) {
  const context = await browser.newContext({
    ...(viewport ? { viewport } : {}),
    ...contextOptions,
  });
  for (const script of initScripts) await context.addInitScript(script);
  const page = await context.newPage();
  if (onError) page.on("pageerror", onError);
  if (acceptDialogs) page.on("dialog", (dialog) => dialog.accept());
  if (onPage) onPage(page);
  const begin = await context.request.get(`${origin}/api/auth/login`, { maxRedirects: 0 });
  assert.equal(begin.status(), 302);
  const authorize = new URL(begin.headers().location);
  authorize.searchParams.set("login_hint", email);
  await page.goto(authorize.href, { waitUntil: "domcontentloaded", timeout });
  const { expect } = await import("@playwright/test");
  await expect(page.locator(".account-actions")).toBeVisible({ timeout });
  return page;
}

export type SharerOperation =
  | "get_page_access"
  | "manage_page_access"
  | "get_project_access"
  | "manage_project_access"
  | "manage_project"
  | "list_projects"
  | "move_page";

export type Sharer = (
  operation: SharerOperation,
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/**
 * A caller for the operations Pages refuses from an API key: the sharing ones,
 * and a move into a shared place. It signs `email` into its own browser
 * context on the first call and returns the operation's body.
 */
export function createSharer(browser: Browser, origin: string, email = "dev@localhost"): Sharer {
  let signedIn: Promise<Page> | undefined;
  return async function share(operation: SharerOperation, args: Record<string, unknown>) {
    const page = await (signedIn ??= signIn(browser, origin, email));
    const { status, body } = await tool(page, operation, args);
    assert.equal(status, 200, `${operation}: ${JSON.stringify(body)}`);
    return body;
  };
}

async function runShareOp(
  actor: Page | Sharer,
  operation: SharerOperation,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (typeof actor === "function") return actor(operation, args);
  const { status, body } = await tool(actor, operation, args);
  assert.equal(status, 200, `${operation}: ${JSON.stringify(body)}`);
  return body;
}

/**
 * Set or clear organization sharing on a Project (`role: null` clears org access).
 */
export async function setProjectOrgRole(
  actor: Page | Sharer,
  projectId: string,
  role: "viewer" | "commenter" | "contractor" | "editor" | null,
  { orgId, nonce = crypto.randomUUID() }: { orgId?: string; nonce?: string } = {},
) {
  const access = (await runShareOp(actor, "get_project_access", {
    project_id: projectId,
  })) as {
    revision?: number;
    organizationOptions?: Array<{ id: string; name?: string }>;
  };
  const expected_revision = access.revision ?? 0;
  if (role === null) {
    const receipt = await runShareOp(actor, "manage_project_access", {
      project_id: projectId,
      action: "set_organization_access",
      organization_id: null,
      expected_revision,
      nonce,
    });
    return {
      projectId,
      orgId: null,
      revision: (receipt.revision as number) ?? expected_revision + 1,
    };
  }
  const resolvedOrgId = orgId ?? access.organizationOptions?.[0]?.id ?? "org-e2e";
  const receipt = await runShareOp(actor, "manage_project_access", {
    project_id: projectId,
    action: "set_organization_access",
    organization_id: resolvedOrgId,
    role,
    expected_revision,
    nonce,
  });
  return {
    projectId,
    orgId: resolvedOrgId,
    revision: (receipt.revision as number) ?? expected_revision + 1,
  };
}

/**
 * Share a Page with the owner's organization by creating (or reusing) a
 * Project, setting its organization role, and moving the Page into it.
 */
export async function sharePageViaProject(
  actor: Page | Sharer,
  pageId: string,
  {
    role,
    title = "Shared Project",
    projectId,
    orgId,
  }: {
    role?: "viewer" | "commenter" | "contractor" | "editor";
    title?: string;
    projectId?: string;
    orgId?: string;
  } = {},
) {
  let targetProjectId = projectId;
  let granted: { projectId: string; orgId: string | null; revision: number } | null = null;
  if (!targetProjectId) {
    const created = await runShareOp(actor, "manage_project", {
      action: "create",
      title,
      nonce: crypto.randomUUID(),
    });
    targetProjectId = created.project_id as string;
    assert.ok(
      targetProjectId,
      `manage_project create returned no project_id: ${JSON.stringify(created)}`,
    );
    granted = await setProjectOrgRole(actor, targetProjectId, role ?? "editor", { orgId });
  } else if (role !== undefined) {
    granted = await setProjectOrgRole(actor, targetProjectId, role, { orgId });
  }
  await runShareOp(actor, "move_page", {
    page_id: pageId,
    project_id: targetProjectId,
    nonce: crypto.randomUUID(),
  });
  return {
    projectId: targetProjectId,
    orgId: granted?.orgId ?? orgId ?? null,
    revision: granted?.revision ?? null,
  };
}

/**
 * Revoke organization sharing for a Page by moving it out of its Project back
 * to Your items (private).
 */
export async function unsharePageViaProject(actor: Page | Sharer, pageId: string) {
  return runShareOp(actor, "move_page", {
    page_id: pageId,
    project_id: null,
    nonce: crypto.randomUUID(),
  });
}

/**
 * Set or clear a Page-level People role override on a Page inside a shared Project.
 */
export async function setPagePeopleRoleOverride(
  actor: Page | Sharer,
  pageId: string,
  role: "viewer" | "commenter" | "editor" | null,
  { nonce = crypto.randomUUID() }: { nonce?: string } = {},
) {
  const current = (await runShareOp(actor, "get_page_access", {
    page_id: pageId,
  })) as { access?: { revision?: number } };
  const expected_revision = current.access?.revision ?? 0;
  return runShareOp(actor, "manage_page_access", {
    page_id: pageId,
    action: "set_people_role_override",
    role,
    expected_revision,
    nonce,
  });
}

/**
 * Ask the parent `local-sharing-e2e.mjs` harness to restart workerd over IPC,
 * optionally swapping build id or variable overrides.
 */
export function restartHost(
  payload: { build?: string; vars?: Record<string, string> } = {},
): Promise<void> {
  assert.equal(typeof process.send, "function", "restartHost requires local-sharing-e2e IPC");
  return new Promise((resolve, reject) => {
    const listener = (message: { type?: string; message?: string } | null) => {
      if (message?.type === "host-restarted") resolve();
      else if (message?.type === "host-restart-failed") reject(new Error(message.message));
      else return;
      process.off("message", listener);
    };
    process.on("message", listener);
    process.send?.({ type: "restart-host", ...payload });
  });
}

/**
 * Create a step logger that pushes step names onto `report.completed` and
 * prints `[prefix] name`.
 */
export function createStepLogger(prefix: string, report: { completed: string[] }) {
  return (name: string) => {
    report.completed.push(name);
    console.log(`[${prefix}] ${name}`);
  };
}
