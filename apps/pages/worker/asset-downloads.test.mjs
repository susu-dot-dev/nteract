import { test } from "node:test";
import assert from "node:assert/strict";
import { Storage } from "./projects-fixture.mjs";
import {
  issueAssetDownload,
  verifyAssetDownload,
  downloadIdentity,
  DOWNLOAD_TTL_MS,
} from "./asset-downloads.ts";
import { openUploadCapability } from "./asset-uploads.ts";
const page = "00000000-0000-4000-8000-000000000001";
const asset = "a".repeat(64);
const now = 1_000_000;
const actorId = "agent:authsu:019e2a000001";
const issuer = {
  principal: "owner",
  canWrite: false,
  credentialKind: "oauth",
  expiresAt: now + 60_000,
};

test("download capabilities bind purpose, Page, asset, actor and remaining credential lifetime", async () => {
  const storage = new Storage();
  const result = await issueAssetDownload(
    storage,
    page,
    asset,
    issuer,
    "https://pages.invalid",
    now,
  );
  const token = new URL(result.download_url).searchParams.get("download");
  assert.equal(Date.parse(result.expires_at), issuer.expiresAt);
  const claims = await verifyAssetDownload(storage, token, page, asset, now);
  assert.equal(downloadIdentity(claims).canWrite, false);
  assert.equal(downloadIdentity(claims).driver, "API");
  assert.equal(downloadIdentity(claims).actor, undefined);
  assert.equal(await openUploadCapability(storage, token), null);
  for (const [p, a, at] of [
    [page, "b".repeat(64), now],
    ["other", asset, now],
    [page, asset, issuer.expiresAt],
  ]) {
    await assert.rejects(verifyAssetDownload(storage, token, p, a, at), {
      code: "download_capability_invalid",
    });
  }
  const agentIssued = await issueAssetDownload(
    storage,
    page,
    asset,
    { ...issuer, actor: { id: actorId } },
    "https://pages.invalid",
    now,
  );
  const agentToken = new URL(agentIssued.download_url).searchParams.get("download");
  const agentClaims = await verifyAssetDownload(storage, agentToken, page, asset, now);
  assert.equal(agentClaims.actor, actorId);
  assert.deepEqual(downloadIdentity(agentClaims).actor, { id: actorId });
  assert.equal(downloadIdentity(agentClaims).driver, "Agent");
  const long = await issueAssetDownload(
    storage,
    page,
    asset,
    { ...issuer, expiresAt: now + DOWNLOAD_TTL_MS * 2 },
    "https://pages.invalid",
    now,
  );
  assert.equal(Date.parse(long.expires_at), now + DOWNLOAD_TTL_MS);
});
