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
import { signCapability } from "./operation-journal.ts";
const page = "00000000-0000-4000-8000-000000000001";
const asset = "a".repeat(64);
const now = 1_000_000;
const actorId = "agent:authsu:019e2a000001";
const issuer = {
  principal: "owner",
  canWrite: false,
  credentialKind: "oauth",
  actor: { id: actorId },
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
  assert.equal(downloadIdentity(claims).driver, "Agent");
  assert.deepEqual(downloadIdentity(claims).actor, { id: actorId });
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
  assert.equal(claims.actor, actorId);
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

test("download issuance and signed capability verification require a canonical actor", async () => {
  const storage = new Storage();
  for (const actor of [undefined, null, "", "not-an-agent", "agent:authsu:%61", 7]) {
    await assert.rejects(
      issueAssetDownload(
        storage,
        page,
        asset,
        { ...issuer, actor: { id: actor } },
        "https://pages.invalid",
        now,
      ),
      { status: 403, code: "access_denied" },
    );
    const token = await signCapability(storage, {
      purpose: "pages-asset-download-v1",
      prefix: "pd1",
      payload: {
        page,
        asset,
        principal: issuer.principal,
        kind: "oauth",
        iat: now,
        exp: issuer.expiresAt,
        actor,
      },
    });
    await assert.rejects(verifyAssetDownload(storage, token, page, asset, now), {
      code: "download_capability_invalid",
    });
  }
  for (const identity of [
    { ...issuer, actor: undefined },
    { ...issuer, credentialKind: "oidc", actor: undefined },
  ])
    await assert.rejects(
      issueAssetDownload(storage, page, asset, identity, "https://pages.invalid", now),
      { status: 403, code: "access_denied" },
    );
});
