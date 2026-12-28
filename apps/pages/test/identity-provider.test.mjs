import assert from "node:assert/strict";
import test from "node:test";
import { IDENTITY_PROVIDER, identityProvider, isIdentityProviderId } from "../identity-provider.ts";
import {
  KILO_CLIENT_METADATA_URL,
  claudeCodeOAuthCommand,
  codexOAuthAddCommand,
  codexOAuthLoginCommand,
  kiloConfig,
  opencodeOAuthAddCommand,
  opencodeOAuthConfig,
  opencodeOAuthLoginCommand,
  setupPrompt,
} from "../agent-client-setup.ts";

test("identityProvider is authsu only", () => {
  const provider = identityProvider({});
  assert.equal(provider.id, IDENTITY_PROVIDER.AUTHSU);
  assert.equal(provider.id, "authsu");
  assert.equal(provider.organizations, true);
  assert.equal(provider.defaultOrganizationShare, "editor");
  assert.equal(provider.defaultAgentPolicyPreset, "own_pages");
  assert.equal(provider.orgProjectDiscovery, true);
  assert.equal(isIdentityProviderId("authsu"), true);
  assert.equal(isIdentityProviderId("kilo"), false);
  assert.equal(isIdentityProviderId("anaconda"), false);
  assert.equal(isIdentityProviderId("tailscale"), false);
  assert.equal(isIdentityProviderId("oidc"), false);
});

test("OAuth client setup recipes target authsu", () => {
  const origin = "https://pages.example";
  const provider = identityProvider({});
  const kilo = JSON.parse(kiloConfig(origin));
  assert.equal(kilo.mcp.pages.oauth.clientId, KILO_CLIENT_METADATA_URL);
  assert.equal(kilo.mcp.pages.oauth.scope, "pages:read pages:write");
  assert.equal(kilo.mcp.pages.headers, undefined);
  assert.match(setupPrompt(origin, provider, { client: "kilo" }), /kilo mcp auth pages/);
  assert.match(claudeCodeOAuthCommand(origin), /claude mcp add --transport http pages/);
  assert.match(codexOAuthAddCommand(origin), /codex mcp add pages --url/);
  assert.equal(codexOAuthLoginCommand, "codex mcp login pages");
  assert.match(opencodeOAuthAddCommand(origin), /opencode mcp add pages --global --url/);
  assert.equal(opencodeOAuthLoginCommand, "opencode mcp auth pages");
  const opencode = JSON.parse(opencodeOAuthConfig(origin));
  assert.equal(opencode.mcp.servers.pages.url, `${origin}/mcp`);
  assert.equal(opencode.mcp.servers.pages.headers, undefined);
});
