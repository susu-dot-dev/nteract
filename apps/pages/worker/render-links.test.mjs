import { test } from "node:test";
import assert from "node:assert/strict";
import { Storage } from "./projects-fixture.mjs";
import {
  RENDER_COOKIE,
  RENDER_CREDENTIAL,
  RENDER_LINK_LIMITS,
  RENDER_LINK_PREFIX,
  RENDER_LINK_TTL_MS,
  canIssueRenderLink,
  consumeRenderLink,
  exchangeRenderLink,
  issueRenderLink,
  renderCookieValues,
  renderIdentity,
  renderLinkShaped,
  renderLinksEnabled,
  renderOriginRefusal,
  renderSessionCookie,
  renderVerdict,
  screenRenderLink,
  screenRenderSession,
  verifyRenderLink,
  verifyRenderSession,
} from "./render-links.ts";
import { issueAssetDownload, openDownloadCapability } from "./asset-downloads.ts";
import { issueAssetUpload, openUploadCapability } from "./asset-uploads.ts";
import { signCapability } from "./operation-journal.ts";

const page = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const origin = "https://pages.invalid";
const now = 1_000_000_000;
/** The Page's owner, a principal other than the claims' minter. */
const owner = "user:owner";
const jti = "A".repeat(22);
const actorId = "agent:authsu:019e2a000001";
const claims = {
  page,
  principal: "user:ns:owner",
  namespace: "user:ns",
  kind: "oauth",
  actor: actorId,
  iat: now,
  exp: now + RENDER_LINK_TTL_MS,
  jti,
};
const tokenOf = (url) => new URL(url).hash.slice("#t=".length);
const linkFor = async (storage, identity, at = now, viewId) =>
  issueRenderLink(storage, { pageId: page, viewId, identity, origin, now: at });
const oauth = {
  principal: "user:ns:owner",
  namespace: "user:ns",
  canWrite: true,
  credentialKind: "oauth",
  actor: { id: actorId },
  expiresAt: now + 60_000,
};

test("renderVerdict decides the claims a render capability carries", () => {
  assert.equal(renderVerdict(claims, { pageId: page, now }), "valid");
  assert.equal(renderVerdict(claims, { pageId: page, now: claims.exp }), "expired");
  assert.equal(renderVerdict({ ...claims, actor: actorId }, { pageId: page, now }), "valid");
  assert.equal(renderVerdict(claims, { pageId: undefined, now }), "invalid");
  for (const [label, value, pageId = page] of [
    ["not an object", null],
    ["an array", [claims]],
    ["another Page", claims, other],
    ["no principal", { ...claims, principal: "" }],
    ["long principal", { ...claims, principal: "x".repeat(1025) }],
    ["namespace type", { ...claims, namespace: 7 }],
    ["invalid actor", { ...claims, actor: "not-an-agent" }],
    ["missing actor", { ...claims, actor: undefined }],
    ["noncanonical actor", { ...claims, actor: "agent:authsu:%61" }],
    ["browser kind", { ...claims, kind: "oidc" }],
    ["api-key kind", { ...claims, kind: "api-key" }],
    ["kilo-token kind", { ...claims, kind: "kilo-token" }],
    ["capability kind", { ...claims, kind: RENDER_CREDENTIAL }],
    ["no jti", { ...claims, jti: undefined }],
    ["short jti", { ...claims, jti: "A".repeat(21) }],
    ["jti alphabet", { ...claims, jti: `${"A".repeat(21)}=` }],
    ["unsafe iat", { ...claims, iat: now + 0.5 }],
    ["unsafe exp", { ...claims, exp: Number.MAX_SAFE_INTEGER + 2 }],
    ["exp at iat", { ...claims, exp: now }],
    ["past the TTL", { ...claims, exp: now + RENDER_LINK_TTL_MS + 1 }],
  ])
    assert.equal(renderVerdict(value, { pageId, now }), "invalid", label);
});

test("link and session purposes stand in for neither each other nor an asset capability", async () => {
  const storage = new Storage();
  const link = tokenOf((await linkFor(storage, oauth)).url);
  const linkClaims = await screenRenderLink(storage, link, { pageId: page, now });
  assert.ok(linkClaims);
  const { session } = await exchangeRenderLink(storage, linkClaims, owner, now);
  assert.match(link, /^pr1\./);
  assert.match(session, /^prs1\./);
  const issuer = { ...oauth, expiresAt: now + RENDER_LINK_TTL_MS };
  const download = new URL(
    (await issueAssetDownload(storage, page, "a".repeat(64), issuer, origin, now)).download_url,
  ).searchParams.get("download");
  const upload = (
    await issueAssetUpload(storage, {
      pageId: page,
      identity: issuer,
      args: { page_id: page },
      origin,
      now,
    })
  ).headers.Authorization.slice("Pages-Upload ".length);
  const at = { pageId: page, now };
  assert.equal(await screenRenderSession(storage, [link], at), null);
  assert.equal(await screenRenderLink(storage, session, at), null);
  for (const token of [download, upload]) {
    assert.equal(await screenRenderLink(storage, token, at), null);
    assert.equal(await screenRenderSession(storage, [token], at), null);
  }
  for (const token of [link, session]) {
    assert.equal(await openDownloadCapability(storage, token), null);
    assert.equal(await openUploadCapability(storage, token), null);
  }
  const { purpose: _link, ...signed } = linkClaims;
  const { purpose, ...carried } = await screenRenderSession(storage, [session], at);
  assert.equal(purpose, "pages-render-session-v1");
  assert.deepEqual(carried, signed);
});

test("a link ends at the OAuth credential's lease or the render TTL", async () => {
  const storage = new Storage();
  const leased = await linkFor(storage, oauth);
  assert.equal(Date.parse(leased.expires_at), oauth.expiresAt);
  const long = { ...oauth, expiresAt: now + RENDER_LINK_TTL_MS * 3 };
  assert.equal(Date.parse((await linkFor(storage, long)).expires_at), now + RENDER_LINK_TTL_MS);
  // A lease with a fraction of a millisecond is floored, not refused.
  const fraction = await linkFor(storage, { ...oauth, expiresAt: now + 60_000.5 });
  assert.equal(Date.parse(fraction.expires_at), now + 60_000);
  assert.equal(
    (await screenRenderLink(storage, tokenOf(fraction.url), { pageId: page, now })).exp,
    now + 60_000,
  );
  const token = tokenOf(leased.url);
  const opened = await verifyRenderLink(storage, token, page, now);
  assert.equal(opened.kind, "oauth");
  await assert.rejects(verifyRenderLink(storage, token, other, now), {
    code: "render_link_invalid",
  });
  await assert.rejects(verifyRenderLink(storage, token, page, oauth.expiresAt), {
    code: "render_link_invalid",
  });
  for (const credentialKind of [
    "api-key",
    "kilo-token",
    "oidc",
    "upload-capability",
    RENDER_CREDENTIAL,
  ])
    await assert.rejects(linkFor(storage, { ...oauth, credentialKind }), {
      status: 403,
      code: "access_denied",
    });
});

test("the link URL is on the public origin with the token only in its fragment", async () => {
  const storage = new Storage();
  const plain = new URL((await linkFor(storage, oauth)).url);
  assert.equal(plain.origin, origin);
  assert.equal(plain.pathname, `/render/${page}`);
  assert.equal(plain.search, "");
  assert.match(plain.hash, /^#t=pr1\.[\w-]+\.[\w-]+$/);
  const view = new URL((await linkFor(storage, oauth, now, "chart")).url);
  assert.equal(view.search, "?view=chart");
  assert.equal(view.searchParams.has("t"), false);
});

test("the actor claim preserves a verified agent actor on renderIdentity", async () => {
  const storage = new Storage();
  const issued = async (identity) => {
    const { url } = await linkFor(storage, identity);
    return screenRenderLink(storage, tokenOf(url), { pageId: page, now });
  };
  const withActor = await issued({
    ...oauth,
    expiresAt: now + RENDER_LINK_TTL_MS,
    actor: { id: actorId },
  });
  assert.equal(withActor.actor, actorId);
  const agentIdentity = renderIdentity(withActor);
  assert.deepEqual(agentIdentity.actor, { id: actorId });
  assert.equal(agentIdentity.driver, "Agent");
  assert.equal(agentIdentity.canWrite, false);
  assert.equal(agentIdentity.credentialKind, RENDER_CREDENTIAL);
  assert.equal(agentIdentity.expiresAt, withActor.exp);
  assert.equal(agentIdentity.upload, undefined);
  assert.ok(Object.isFrozen(agentIdentity));
  for (const actor of [undefined, null, { id: "not-an-agent" }, { id: "agent:authsu:%61" }])
    await assert.rejects(linkFor(storage, { ...oauth, actor }), {
      status: 403,
      code: "access_denied",
    });
});

test("signed render links and sessions reject a missing or malformed actor", async () => {
  const storage = new Storage();
  for (const actor of [undefined, null, "", "not-an-agent", "agent:authsu:%61", 7]) {
    const payload = { ...claims, actor };
    const link = await signCapability(storage, {
      purpose: "pages-render-link-v1",
      prefix: "pr1",
      payload,
    });
    const session = await signCapability(storage, {
      purpose: "pages-render-session-v1",
      prefix: "prs1",
      payload,
    });
    assert.equal(await screenRenderLink(storage, link, { pageId: page, now }), null);
    assert.equal(await screenRenderSession(storage, [session], { pageId: page, now }), null);
    await assert.rejects(verifyRenderLink(storage, link, page, now), {
      code: "render_link_invalid",
    });
    await assert.rejects(verifyRenderSession(storage, [session], page, now), {
      code: "render_session_invalid",
    });
  }
});

const entry = (id, principal, exp) => [RENDER_LINK_PREFIX + id, { principal, exp }];
const ids = (count, principal, exp, from = 0) =>
  Array.from({ length: count }, (_, index) => entry(`id-${from + index}`, principal, exp));

test("consumeRenderLink decides every exchange from the stored ids", () => {
  const live = now + 1;
  const consume = (stored) => consumeRenderLink(stored, claims, owner, now);
  const byOwner = (stored) =>
    consumeRenderLink(stored, { ...claims, principal: owner }, owner, now);
  assert.deepEqual(consume([]), { verdict: "consumed", expired: [] });
  assert.equal(consume([entry(jti, claims.principal, live)]).verdict, "used");
  assert.equal(consume([entry(jti, "someone", now)]).verdict, "used");
  const { principal, page: pageLimit } = RENDER_LINK_LIMITS;
  const shared = pageLimit - principal;
  assert.equal(shared, 448);
  assert.equal(consume(ids(principal - 1, claims.principal, live)).verdict, "consumed");
  assert.equal(consume(ids(principal, claims.principal, live)).verdict, "principal_limit");
  // Everyone but the owner shares 448 ids.
  assert.equal(consume(ids(shared - 1, "someone", live)).verdict, "consumed");
  assert.equal(consume(ids(shared, "someone", live)).verdict, "page_limit");
  // The owner's ids don't count against that share.
  assert.equal(
    consume([...ids(shared - 1, "someone", live), ...ids(principal, owner, live, 1000)]).verdict,
    "consumed",
  );
  // The owner still opens links while everyone else is at the limit, up to its own 64.
  const crowd = ids(shared, "someone", live);
  assert.equal(byOwner(crowd).verdict, "consumed");
  assert.equal(byOwner([...crowd, ...ids(principal - 1, owner, live, 1000)]).verdict, "consumed");
  assert.equal(
    byOwner([...crowd, ...ids(principal, owner, live, 1000)]).verdict,
    "principal_limit",
  );
  // The minter's own limit comes first.
  assert.equal(
    consume([...ids(principal, claims.principal, live), ...ids(shared, "x", live, 100)]).verdict,
    "principal_limit",
  );
  // An expired id frees its slot and is listed for deletion.
  const full = [...ids(principal - 1, claims.principal, live), entry("old", claims.principal, now)];
  assert.deepEqual(consume(full), {
    verdict: "consumed",
    expired: [RENDER_LINK_PREFIX + "old"],
  });
  const crowded = [...ids(shared - 1, "x", live), entry("old", "x", now - 1)];
  assert.equal(consume(crowded).verdict, "consumed");
  // A value this code did not write counts against the shared ids and stays.
  const unreadable = [...ids(shared - 1, "x", live), [RENDER_LINK_PREFIX + "odd", "garbage"]];
  assert.deepEqual(consume(unreadable), { verdict: "page_limit", expired: [] });
  assert.equal(byOwner(unreadable).verdict, "consumed");
});

test("an exchange records the id durably, once, and signs a session with the link's claims", async () => {
  const storage = new Storage();
  const order = [];
  const put = storage.put.bind(storage);
  storage.put = async (key, value) => {
    order.push(["put", key]);
    return put(key, value);
  };
  storage.sync = async () => {
    order.push(["sync"]);
  };
  storage.values.set(RENDER_LINK_PREFIX + "gone", { principal: "x", exp: now - 1 });
  const exchanged = await exchangeRenderLink(storage, claims, owner, now);
  assert.equal(exchanged.expires_at, new Date(claims.exp).toISOString());
  assert.equal(storage.values.has(RENDER_LINK_PREFIX + "gone"), false);
  assert.deepEqual(storage.values.get(RENDER_LINK_PREFIX + jti), {
    principal: claims.principal,
    exp: claims.exp,
  });
  const recorded = order.findIndex(([, key]) => key === RENDER_LINK_PREFIX + jti);
  assert.ok(recorded >= 0 && order[recorded + 1]?.[0] === "sync", JSON.stringify(order));
  const session = await verifyRenderSession(storage, ["garbage", exchanged.session], page, now);
  assert.deepEqual(session, { ...claims, purpose: "pages-render-session-v1" });
  await assert.rejects(exchangeRenderLink(storage, claims, owner, now), {
    status: 409,
    code: "render_link_used",
  });
  for (const principal of ids(RENDER_LINK_LIMITS.principal, "busy", now + 5))
    storage.values.set(principal[0], principal[1]);
  await assert.rejects(
    exchangeRenderLink(storage, { ...claims, principal: "busy", jti: "B".repeat(22) }, owner, now),
    { status: 429, code: "render_link_limit" },
  );
  await assert.rejects(verifyRenderSession(storage, [], page, now), {
    status: 401,
    code: "render_session_invalid",
  });
  await assert.rejects(verifyRenderSession(storage, [exchanged.session], other, now), {
    code: "render_session_invalid",
  });
});

test("the session cookie names its Page's render path and the time left", () => {
  assert.equal(
    renderSessionCookie(page, "prs1.a.b", now + 61_500, now),
    `__Secure-pages_render=prs1.a.b; Path=/render/${page}/; Max-Age=61; HttpOnly; Secure; SameSite=Strict`,
  );
  assert.match(renderSessionCookie(page, "t", now, now), /Max-Age=1;/);
  assert.match(renderSessionCookie(page, "t", now - 5_000, now), /Max-Age=1;/);
});

test("renderCookieValues keeps every value of the name that can be a session token", () => {
  assert.deepEqual(renderCookieValues(null), []);
  assert.deepEqual(renderCookieValues("other=1"), []);
  assert.deepEqual(renderCookieValues(`${RENDER_COOKIE}=prs1.a.b`), ["prs1.a.b"]);
  assert.deepEqual(
    renderCookieValues(`a=1; ${RENDER_COOKIE}=prs1.forged; ${RENDER_COOKIE}=prs1.a.b; b=2`),
    ["prs1.forged", "prs1.a.b"],
  );
  // Junk, a link token and anything too long never reach a Page host.
  const long = `prs1.${"y".repeat(4091)}`;
  assert.deepEqual(
    renderCookieValues(
      ["forged", "pr1.a.b", "prs1", "prs1x.a.b", `prs1.${"x".repeat(4092)}`, "prs1.a,b", "", long]
        .map((value) => `${RENDER_COOKIE}=${value}`)
        .join("; "),
    ),
    [long],
  );
  const many = Array.from({ length: 12 }, (_, index) => `${RENDER_COOKIE}=prs1.v${index}`).join(
    "; ",
  );
  assert.deepEqual(
    renderCookieValues(many),
    Array.from({ length: 8 }, (_, index) => `prs1.v${index}`),
  );
  assert.deepEqual(renderCookieValues(`x${RENDER_COOKIE}=prs1.v`), []);
});

test("renderLinkShaped admits a link token's shape and nothing else", () => {
  for (const value of ["pr1.a.b", `pr1.${"a".repeat(4092)}`])
    assert.equal(renderLinkShaped(value), true);
  for (const value of [
    undefined,
    7,
    "",
    "pr1",
    "prs1.a.b",
    "pr10.a.b",
    " pr1.a.b ",
    "pr1.a.b\n",
    "pr1.a\u00e9.b",
    "pr1.a\u2028.b",
    "pr1.a+b/c=",
    `pr1.${"a".repeat(4093)}`,
  ])
    assert.equal(renderLinkShaped(value), false, JSON.stringify(value));
});

test("renderOriginRefusal admits only this origin's own requests", () => {
  // An upgrade is a GET that needs the Origin, as the exchange does.
  for (const method of ["GET", "HEAD", "POST", "UPGRADE"])
    for (const origin_ of [null, origin, "https://evil.invalid"])
      for (const site of [null, "same-origin", "same-site", "cross-site", "none"]) {
        const headers = new Headers();
        if (origin_) headers.set("origin", origin_);
        if (site) headers.set("sec-fetch-site", site);
        if (method === "UPGRADE") headers.set("upgrade", "websocket");
        const request = new Request(`${origin}/render/${page}/connect`, {
          method: method === "UPGRADE" ? "GET" : method,
          headers,
        });
        const read = method === "GET" || method === "HEAD";
        const admitted =
          (origin_ === null || origin_ === origin) &&
          (site === null || site === "same-origin") &&
          (read || origin_ === origin);
        const refusal = renderOriginRefusal(request, origin);
        assert.equal(refusal === null, admitted, `${method} ${origin_} ${site}`);
        if (refusal) {
          assert.equal(refusal.status, 403);
          assert.equal(refusal.reason, "origin_rejected");
        }
      }
});

test("render links are on only for PAGES_RENDER_LINKS=true", () => {
  for (const value of [undefined, null, "", "false", "1", "yes", "TRUE", true])
    assert.equal(renderLinksEnabled({ PAGES_RENDER_LINKS: value }), false, String(value));
  assert.equal(renderLinksEnabled(undefined), false);
  assert.equal(renderLinksEnabled({ PAGES_RENDER_LINKS: "true" }), true);
  assert.equal(renderLinksEnabled({ PAGES_RENDER_LINKS: " true\n" }), true);
});

test("canIssueRenderLink admits only OAuth credentials with a canonical actor", () => {
  assert.equal(canIssueRenderLink(oauth), true, "oauth");
  assert.equal(canIssueRenderLink({ credentialKind: "oauth" }), false);
  assert.equal(canIssueRenderLink({ credentialKind: "oidc" }), false);
  assert.equal(canIssueRenderLink({ ...oauth, actor: { id: "not-an-agent" } }), false);
  for (const credentialKind of [
    "api-key",
    "kilo-token",
    "oidc",
    "upload-capability",
    RENDER_CREDENTIAL,
    undefined,
  ])
    assert.equal(
      canIssueRenderLink({ credentialKind, actor: { id: actorId } }),
      false,
      String(credentialKind),
    );
});
