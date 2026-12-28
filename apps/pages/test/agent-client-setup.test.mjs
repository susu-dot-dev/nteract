import assert from "node:assert/strict";
import test from "node:test";
import {
  ASSET_UPLOAD_SCHEME,
  KILO_CLIENT_METADATA_URL,
  assetUploadCommand,
  cimdClientMetadataExample,
  claudeCodeOAuthCommand,
  codexOAuthAddCommand,
  codexOAuthConfig,
  codexOAuthLoginCommand,
  kiloConfig,
  opencodeOAuthAddCommand,
  opencodeOAuthConfig,
  opencodeOAuthLoginCommand,
  setupPrompt,
} from "../agent-client-setup.ts";
import { identityProvider } from "../identity-provider.ts";

test("authsu OAuth recipes omit API keys and client-asserted labels", () => {
  const origin = "https://pages.example";
  const provider = identityProvider({});
  const kilo = JSON.parse(kiloConfig(origin));
  assert.equal(kilo.mcp.pages.url, `${origin}/mcp`);
  assert.deepEqual(kilo.mcp.pages.oauth, {
    clientId: KILO_CLIENT_METADATA_URL,
    scope: "pages:read pages:write",
  });
  assert.equal(kilo.mcp.pages.headers, undefined);

  const opencode = JSON.parse(opencodeOAuthConfig(origin));
  assert.equal(opencode.mcp.servers.pages.url, `${origin}/mcp`);
  assert.equal(opencode.mcp.servers.pages.headers, undefined);

  assert.equal(codexOAuthConfig(origin), `[mcp_servers.pages]\nurl = "${origin}/mcp"`);
  assert.equal(codexOAuthAddCommand(origin), `codex mcp add pages --url ${origin}/mcp`);
  assert.equal(codexOAuthLoginCommand, "codex mcp login pages");
  assert.equal(
    opencodeOAuthAddCommand(origin),
    `opencode mcp add pages --global --url ${origin}/mcp`,
  );
  assert.equal(opencodeOAuthLoginCommand, "opencode mcp auth pages");
  assert.equal(
    claudeCodeOAuthCommand(origin),
    `claude mcp add --transport http pages ${origin}/mcp`,
  );
  assert.match(setupPrompt(origin, provider), /no API keys/i);
  assert.match(setupPrompt(origin, provider, { client: "kilo" }), /KILO|kilo mcp auth pages/);
  assert.equal(JSON.parse(cimdClientMetadataExample).token_endpoint_auth_method, "none");
  assert.equal(
    assetUploadCommand({
      file: "chart.png",
      contentType: "image/png",
      token: "pu1.abc",
      uploadUrl: `${origin}/upload`,
    }),
    `curl -sS --data-binary @chart.png -H 'Content-Type: image/png' -H 'Authorization: ${ASSET_UPLOAD_SCHEME} pu1.abc' '${origin}/upload'`,
  );
});
