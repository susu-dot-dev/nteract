// TEST-ONLY ENTRY: build.mjs never imports this file. The E2E runner bundles it
// into a temporary directory without a deployment receipt. Never deploy it.
import worker from "../../worker/index.ts";
import { fixtureAuthsuFetch } from "./local-authsu-fetch.mjs";
export { Page, Catalog, PageRecords, Space, Profiles, OrgCatalog } from "../../worker/index.ts";

const origin = PAGES_E2E_ORIGIN;
const outbound = fixtureAuthsuFetch(
  origin,
  PAGES_E2E_AUTHSU_ORIGIN,
  PAGES_E2E_AUTHSU_CLIENT_SECRET,
  PAGES_E2E_RESPONSES,
  globalThis.fetch.bind(globalThis),
  { forwardUnknown: true },
);
// An MCP Events callback no request leaves the process for. It answers the
// challenge, and /e2e/webhooks lists what it received.
const WEBHOOK_RECEIVER = "https://receiver.example.com/e2e";
const webhooks = [];
globalThis.fetch = async (input, init) => {
  if (input !== WEBHOOK_RECEIVER) return outbound(input, init);
  const body = JSON.parse(init.body);
  webhooks.push({ body: init.body, headers: init.headers });
  return body.type === "verification"
    ? Response.json({ challenge: body.challenge })
    : new Response(null, { status: 204 });
};
export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== origin || env.PAGES_E2E_ONLY !== "true")
      return new Response("Local test fixture only", { status: 403 });
    if (url.pathname === "/e2e/webhooks") return Response.json(webhooks);
    return worker.fetch(request, env, ctx);
  },
};
