import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./index.ts";
import { world } from "./projects-fixture.mjs";
import {
  authorizeAssetSource,
  readUpstreamSources,
  requireProjectReader,
} from "./gateway-forward.ts";
import { checkProjectPreview } from "./link-previews.ts";
import { resolveProjectContent } from "./project-content.ts";
import { PROJECT_HOME_HEADER } from "./org-catalog-projects.ts";
import { registerOrgProjectRoute } from "./org-project-routes.ts";
import { readPublishedProjectPreview } from "./published-preview.ts";
import { sqliteD1 } from "../test/sqlite-d1.mjs";

const orgId = "org-owner-fixture";
const projectId = "prj_83b8d037-6749-448e-95d9-4c1ac8e530f9";
const pageId = "a5531f64-5dcc-4696-9e97-0ca58113b61b";
const request = new Request("https://pages.invalid/api/tools", {
  headers: { authorization: "Bearer caller" },
});
const home = (status, marker, body = {}) =>
  Response.json(body, {
    status,
    headers: marker ? { [PROJECT_HOME_HEADER]: marker } : {},
  });

test("Project reader, content and previews use the caller's org and only fall back on an explicit miss", async () => {
  let marker = "hit";
  let status = 200;
  let legacy = 0;
  const env = {
    DB: { prepare: () => assert.fail("authenticated routing must not query D1") },
    ORG_CATALOGS: {
      getByName(name) {
        assert.equal(name, orgId);
        return {
          async fetch(req) {
            const body = await req.json();
            assert.equal(body.org_id, orgId);
            return home(status, marker, {
              space_id: projectId,
              document_id: pageId,
              owner: "owner",
              title: "Project",
              role: "viewer",
            });
          },
        };
      },
    },
    PROJECTS: {
      getByName() {
        legacy++;
        return { fetch: async () => home(404, null) };
      },
    },
    CATALOGS: { getByName: () => assert.fail("no legacy catalog") },
    PAGES: { getByName: () => ({ fetch: async () => home(200, null) }) },
  };
  const opts = { orgId };
  const signal = AbortSignal.timeout(5000);
  const resolved = await requireProjectReader(request, env, projectId, opts);
  assert.equal(resolved.documentId, pageId);
  assert.equal(
    (await resolveProjectContent(env, { project_id: projectId }, signal, opts)).page_id,
    pageId,
  );
  assert.equal((await checkProjectPreview(request, env, projectId, opts)).space_id, projectId);
  assert.equal(legacy, 0);

  for (const [responseStatus, responseMarker] of [
    [404, "hit"],
    [503, null],
    [503, "miss"],
  ]) {
    status = responseStatus;
    marker = responseMarker;
    await assert.rejects(() => requireProjectReader(request, env, projectId, opts));
    await assert.rejects(() => resolveProjectContent(env, { project_id: projectId }, signal, opts));
    assert.equal(await checkProjectPreview(request, env, projectId, opts), null);
    assert.equal(legacy, 0, "denial or an unknown result cannot fall through");
  }
  status = 404;
  marker = "miss";
  await assert.rejects(() => requireProjectReader(request, env, projectId, opts));
  await assert.rejects(() => resolveProjectContent(env, { project_id: projectId }, signal, opts));
  assert.equal(await checkProjectPreview(request, env, projectId, opts), null);
  assert.equal(legacy, 3);
});

test("Project copy sources carry verified org context through reader and content admission", async () => {
  const paths = [];
  const env = {
    DB: { prepare: () => assert.fail("copy routing must not query D1") },
    ORG_CATALOGS: {
      getByName(name) {
        assert.equal(name, orgId);
        return { fetch: async () => home(200, "hit", { document_id: pageId, owner: "owner" }) };
      },
    },
    PROJECTS: { getByName: () => assert.fail("no legacy Project") },
    CATALOGS: { getByName: () => assert.fail("no legacy Catalog") },
    PAGES: {
      getByName(name) {
        assert.equal(name, pageId);
        return {
          fetch: async (req) => {
            paths.push(new URL(req.url).pathname);
            return home(200, null);
          },
        };
      },
    },
  };
  const signal = AbortSignal.timeout(5000);
  assert.equal(
    await authorizeAssetSource(request, env, { project_id: projectId }, signal, orgId),
    pageId,
  );
  assert.deepEqual(
    await readUpstreamSources(request, env, { project_id: projectId }, [], signal, orgId),
    [],
  );
  assert.deepEqual(paths, [
    "/internal/content-target",
    "/internal/assets/authorize",
    "/internal/content-target",
  ]);
});

test("anonymous published Project previews still use the D1 directory and respect the Project lifecycle", async (t) => {
  const db = sqliteD1(t).open();
  await registerOrgProjectRoute(db, {
    projectId,
    orgId,
    createdAt: "2026-05-01T10:00:00.000Z",
  });
  let active = true;
  const env = {
    DB: db,
    ORG_CATALOGS: {
      getByName(name) {
        assert.equal(name, orgId);
        return {
          fetch: async () =>
            active ? home(200, "hit", { document_id: pageId, owner: "owner" }) : home(404, "hit"),
        };
      },
    },
    PROJECTS: { getByName: () => assert.fail("directory hit must not use legacy Project") },
    CATALOGS: { getByName: () => assert.fail("directory hit must not use legacy Catalog") },
    PAGES: {
      getByName(name) {
        assert.equal(name, pageId);
        return { fetch: async () => home(200, null, { title: "Published" }) };
      },
    },
  };
  assert.equal((await readPublishedProjectPreview(env, projectId)).pageId, pageId);
  active = false;
  assert.equal(await readPublishedProjectPreview(env, projectId), null);
});

test("gateway passes authenticated organization to Project tools, previews, assets and connect", async (t) => {
  const w = await world(t);
  await w.organizations("owner", [{ id: orgId, name: "Owner org" }]);
  const project = await w.createProject();
  const browserHeaders = await w.credential("owner", "/internal/access", "", true);
  const prepare = w.db.prepare.bind(w.db);
  t.mock.method(w.db, "prepare", (sql) => {
    assert.doesNotMatch(sql, /org_project_routes/i);
    return prepare(sql);
  });
  let mode = "hit";
  let orgCalls = 0;
  w.env.ORG_CATALOGS = {
    getByName(name) {
      assert.equal(name, orgId);
      return {
        async fetch(req) {
          orgCalls++;
          const body = await req.json();
          assert.equal(body.org_id, orgId);
          if (mode !== "hit")
            return home(
              mode === "error" ? 503 : 404,
              mode === "denied" ? "hit" : mode === "miss" ? "miss" : null,
            );
          return home(200, "hit", {
            space_id: project.project_id,
            document_id: project.document_id,
            owner: w.owner,
            title: "Launch",
            role: "owner",
          });
        },
      };
    },
  };
  assert.equal(
    (await w.call("owner", "get_project", { project_id: project.project_id })).status,
    200,
  );
  assert.equal(
    (await w.call("owner", "read_page", { project_id: project.project_id })).status,
    200,
  );
  const headers = { ...browserHeaders, "sec-fetch-site": "same-origin" };
  const preview = await worker.fetch(
    new Request(`https://pages.invalid/project/${project.project_id}/meta.json`, { headers }),
    w.env,
  );
  assert.equal(preview.status, 200);
  for (const path of [
    `/api/connect?project=${project.project_id}`,
    `/api/projects/${project.project_id}/assets/${"a".repeat(64)}`,
  ]) {
    const before = orgCalls;
    await worker.fetch(new Request(`https://pages.invalid${path}`, { headers }), w.env);
    assert.ok(orgCalls > before, path);
  }
  mode = "denied";
  assert.equal(
    (await w.call("owner", "get_project", { project_id: project.project_id })).status,
    404,
    "denial does not fall through to the existing legacy Project",
  );
  mode = "miss";
  assert.equal(
    (await w.call("owner", "get_project", { project_id: project.project_id })).status,
    200,
    "legacy Project remains reachable",
  );
  mode = "error";
  assert.equal(
    (await w.call("owner", "get_project", { project_id: project.project_id })).status,
    503,
    "outage does not fall through",
  );
});
