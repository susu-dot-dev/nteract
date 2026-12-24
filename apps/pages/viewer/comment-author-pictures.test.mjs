import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement, useContext } from "react";
import { createRoot } from "react-dom/client";
import {
  agentSubjectDisplayName,
  readProfiles,
  sessionSubjectTargets,
  subjectDisplayName,
  subjectTargets,
  useSessionSubjectAuthors,
  useSubjectProfiles,
} from "./comment-author-pictures.ts";
import { SubjectProfilesContext } from "./ProfilePicture.tsx";
import { sourceProfileAuthors } from "./source-profile-targets.ts";

test("targets are bounded to named authors and normalize verified actors", () => {
  const result = JSON.parse(
    subjectTargets([
      { principal: "p", actor: { id: "abc" } },
      { principal: "p", actor: { id: "agent:authsu:abc" } },
      { principal: "q", actor: { id: "agent:unknown:abc" } },
      { actor: { id: "abc" } },
    ]),
  );
  assert.deepEqual(result, {
    principals: ["p", "q"],
    actors: [{ principal: "p", actorId: "agent:authsu:abc" }],
  });
});

test("malformed table entries are ignored", () => {
  const profiles = readProfiles({
    users: {
      p: { displayName: "Name", pictureUrl: null, removed: false },
      bad: { displayName: 42, pictureUrl: null, removed: false },
    },
    agents: null,
  });
  assert.equal(profiles.users.p.displayName, "Name");
  assert.equal(profiles.users.bad, undefined);
  assert.equal(Object.keys(profiles.agents).length, 0);
});

test("session targets use authenticated IDs and stable set equality, not display snapshots", () => {
  const session = {
    peers: new Map([
      ["peer", { at: 1, profile: { principal: "person", displayName: "Untrusted" } }],
    ]),
    agentPresence: new Map([["a", { principal: "owner", actor: "raw-id", displayName: "Spoof" }]]),
    agentProgress: new Map(),
    threadActivity: new Map(),
    commentTypingPeers: new Map(),
    actorProfiles: new Map([
      ["actor", { principal: "writer", displayName: "Old" }],
      ["unattested", { principal: "unrelated", displayName: "Old" }],
    ]),
    attestedChanges: new Map([["change", "actor"]]),
    changeIdentities: new Map([
      ["hash", { principal: "owner", actor: "agent:authsu:raw-id", displayName: "Old agent" }],
    ]),
  };
  const before = sessionSubjectTargets(session);
  assert.deepEqual(JSON.parse(before), {
    principals: ["owner", "person", "writer"],
    actors: [{ principal: "owner", actorId: "agent:authsu:raw-id" }],
  });
  session.peers.get("peer").at = 2;
  session.peers.get("peer").profile.displayName = "Different snapshot";
  assert.equal(sessionSubjectTargets(session), before);
  session.commentTypingPeers.set("typing", { profile: { principal: "typist" } });
  assert.ok(JSON.parse(sessionSubjectTargets(session)).principals.includes("typist"));
  assert.equal(subjectDisplayName(null, "person"), "Collaborator");
  const profiles = {
    users: { person: { displayName: "Person" } },
    agents: { "agent:authsu:raw-id": { displayName: "Agent profile" } },
  };
  assert.equal(subjectDisplayName(profiles, "person"), "Person");
  assert.equal(subjectDisplayName(profiles, "person", "raw-id"), "Agent profile · Person");
  assert.equal(subjectDisplayName(profiles, "person", "agent:unknown:raw-id"), "Agent · Person");
});

test("one Page profile lookup serves blocks and ignores caret-only updates", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  const requests = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (url, options) => new Promise((resolve) => requests.push({ url, options, resolve })),
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const listeners = new Set();
  const session = {
    peers: new Map([["peer", { at: 1, profile: { principal: "person" } }]]),
    agentPresence: new Map(),
    agentProgress: new Map(),
    threadActivity: new Map(),
    commentTypingPeers: new Map(),
    actorProfiles: new Map(),
    attestedChanges: new Map(),
    changeIdentities: new Map(),
    watchPresence: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  function Block() {
    const profiles = useContext(SubjectProfilesContext);
    return createElement("span", null, profiles?.users.person?.displayName ?? "neutral");
  }
  function Page({ pageId }) {
    const authors = useSessionSubjectAuthors(pageId ? session : null);
    const profiles = useSubjectProfiles(pageId, "reader", authors);
    return createElement(
      SubjectProfilesContext.Provider,
      { value: profiles },
      ...Array.from({ length: 8 }, (_, key) => createElement(Block, { key })),
    );
  }
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await act(async () => root.render(createElement(Page, { pageId: "one" })));
    assert.equal(requests.length, 1);
    await act(async () =>
      requests[0].resolve(
        Response.json({
          users: { person: { displayName: "Person", pictureUrl: null, removed: false } },
          agents: {},
        }),
      ),
    );
    await act(async () => {
      session.peers.get("peer").at++;
      for (const listener of listeners) listener();
    });
    assert.equal(requests.length, 1);
    assert.equal(dom.window.document.body.textContent, "Person".repeat(8));
    await act(async () => root.render(createElement(Page, { pageId: undefined })));
    assert.equal(dom.window.document.body.textContent, "neutral".repeat(8));
    await act(async () => root.render(createElement(Page, { pageId: "two" })));
    assert.equal(requests.length, 2);
    assert.equal(dom.window.document.body.textContent, "neutral".repeat(8));
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("a Page or reader change aborts old work and never renders its result", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  const requests = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (url, options) => new Promise((resolve) => requests.push({ url, options, resolve })),
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  function View({ pageId, reader }) {
    const profiles = useSubjectProfiles(pageId, reader, [{ principal: "p" }]);
    return createElement("span", null, profiles?.users.p?.displayName ?? "neutral");
  }
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await act(async () => root.render(createElement(View, { pageId: "one", reader: "r1" })));
    await act(async () => root.render(createElement(View, { pageId: "two", reader: "r2" })));
    assert.equal(requests[0].options.signal.aborted, true);
    assert.equal(dom.window.document.body.textContent, "neutral");
    await act(async () => {
      requests[0].resolve(
        Response.json({
          users: { p: { displayName: "Stale", pictureUrl: null, removed: false } },
          agents: {},
        }),
      );
      requests[1].resolve(
        Response.json({
          users: { p: { displayName: "Current", pictureUrl: null, removed: false } },
          agents: {},
        }),
      );
    });
    assert.equal(dom.window.document.body.textContent, "Current");
    await act(async () => root.render(createElement(View, { pageId: "two", reader: "r3" })));
    assert.equal(dom.window.document.body.textContent, "neutral");
    await act(async () => root.render(createElement(View, { pageId: "two", reader: "r2" })));
    assert.equal(
      dom.window.document.body.textContent,
      "neutral",
      "returning to an earlier scope must fetch again",
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("source history authors share bounded requests and retry only the failed batch", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  const requests = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (url, options) =>
      new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })),
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const producer = { by: { principal: "p00" } };
  const history = Array.from({ length: 59 }, (_, i) => ({
    by: { principal: `p${String(i + 1).padStart(2, "0")}` },
  }));
  assert.deepEqual(sourceProfileAuthors(producer, history, false), [producer.by]);
  const authors = sourceProfileAuthors(producer, history, true);
  function View() {
    const profiles = useSubjectProfiles("page", "reader", authors);
    return createElement("span", null, profiles?.users.p00?.displayName ?? "neutral");
  }
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await act(async () => root.render(createElement(View)));
    assert.equal(requests.length, 1, "one panel lookup starts, not one request per writer");
    assert.equal(JSON.parse(requests[0].options.body).principals.length, 50);
    await act(async () =>
      requests[0].resolve(
        Response.json({
          users: { p00: { displayName: "Current", pictureUrl: null, removed: false } },
          agents: {},
        }),
      ),
    );
    assert.equal(requests.length, 2);
    const secondBatch = JSON.parse(requests[1].options.body);
    assert.equal(secondBatch.principals.length, 10);
    await act(async () => requests[1].reject(new TypeError("Failed to fetch")));
    assert.equal(dom.window.document.body.textContent, "neutral");
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event("online"));
      dom.window.dispatchEvent(new dom.window.Event("focus"));
    });
    assert.equal(requests.length, 3, "repeated wakeups do not start overlapping requests");
    assert.deepEqual(JSON.parse(requests[2].options.body), secondBatch);
    await act(async () => requests[2].resolve(Response.json({ users: {}, agents: {} })));
    assert.equal(dom.window.document.body.textContent, "Current");
    await act(async () => dom.window.dispatchEvent(new dom.window.Event("focus")));
    assert.equal(requests.length, 3, "a completed lookup does not retry");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("focus retries unanswered requests, but changing scope removes the old retry", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  const requests = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (url, options) =>
      new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })),
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  function View({ pageId }) {
    const profiles = useSubjectProfiles(pageId, "reader", [{ principal: "p" }]);
    return createElement("span", null, profiles?.users.p?.displayName ?? "neutral");
  }
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await act(async () => root.render(createElement(View, { pageId: "old" })));
    await act(async () => requests[0].reject(new TypeError("Failed to fetch")));
    await act(async () => dom.window.dispatchEvent(new dom.window.Event("focus")));
    assert.equal(requests.length, 2);
    await act(async () => requests[1].reject(new TypeError("Failed to fetch")));
    await act(async () => root.render(createElement(View, { pageId: "new" })));
    assert.equal(requests.length, 3);
    await act(async () => dom.window.dispatchEvent(new dom.window.Event("online")));
    assert.equal(requests.length, 3, "the old waiting scope no longer listens");
    assert.match(requests[2].url, /\/new\/subject-profiles$/);
    await act(async () =>
      requests[2].resolve(Response.json({ error: "No access" }, { status: 403 })),
    );
    await act(async () => dom.window.dispatchEvent(new dom.window.Event("focus")));
    assert.equal(requests.length, 3, "a refusal is not retried as an outage");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("agentSubjectDisplayName keeps unverified agents neutral and useSubjectProfiles keeps existing profiles while loading new targets on the same Page", async () => {
  const profiles = {
    users: { alice: { displayName: "Alice", pictureUrl: null, removed: false } },
    agents: { "agent:authsu:bot": { displayName: "Reviewer", pictureUrl: null, removed: false } },
  };
  assert.equal(agentSubjectDisplayName(null, "alice", undefined), "Agent");
  assert.equal(agentSubjectDisplayName(profiles, "alice", undefined), "Agent · Alice");
  assert.equal(agentSubjectDisplayName(profiles, "alice", "bot"), "Reviewer · Alice");

  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  const requests = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (url, options) =>
      new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })),
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  function View({ authors }) {
    const loaded = useSubjectProfiles("page", "reader", authors);
    return createElement(
      "span",
      null,
      `${loaded?.users.p1?.displayName ?? "neutral"}|${loaded?.users.p2?.displayName ?? "neutral"}`,
    );
  }
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await act(async () => root.render(createElement(View, { authors: [{ principal: "p1" }] })));
    await act(async () =>
      requests[0].resolve(
        Response.json({
          users: { p1: { displayName: "One", pictureUrl: null, removed: false } },
          agents: {},
        }),
      ),
    );
    assert.equal(dom.window.document.body.textContent, "One|neutral");
    await act(async () =>
      root.render(createElement(View, { authors: [{ principal: "p1" }, { principal: "p2" }] })),
    );
    assert.equal(requests.length, 2);
    assert.equal(
      dom.window.document.body.textContent,
      "One|neutral",
      "existing profiles do not flicker to neutral when a new author joins the same Page",
    );
    await act(async () =>
      requests[1].resolve(
        Response.json({
          users: {
            p1: { displayName: "One", pictureUrl: null, removed: false },
            p2: { displayName: "Two", pictureUrl: null, removed: false },
          },
          agents: {},
        }),
      ),
    );
    assert.equal(dom.window.document.body.textContent, "One|Two");
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("host invalidations refresh independent Page and source lookups, coalescing in-flight bursts", async () => {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const saved = new Map();
  const requests = [];
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: (url, options) =>
      new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })),
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const listeners = new Set();
  const session = {
    pageId: "page",
    identity: { principal: "reader" },
    access: { canRead: true },
    alive: true,
    watchSubjectProfiles: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const response = (id, name) =>
    Response.json({
      users: { [id]: { displayName: name, pictureUrl: null, removed: false } },
      agents: {},
    });
  const send = () => {
    for (const listener of listeners) listener();
  };
  function View({ pageId = "page", reader = "reader", active = session }) {
    const page = useSubjectProfiles(pageId, reader, [{ principal: "author" }], active);
    const sources = useSubjectProfiles(pageId, reader, [{ principal: "producer" }], active);
    return createElement(
      "span",
      null,
      `${page?.users.author?.displayName ?? "neutral"}|${sources?.users.producer?.displayName ?? "neutral"}`,
    );
  }
  const root = createRoot(dom.window.document.getElementById("root"));
  try {
    await act(async () => root.render(createElement(View)));
    assert.equal(requests.length, 2);
    await act(async () => {
      requests[0].resolve(response("author", "Old author"));
      requests[1].resolve(response("producer", "Old producer"));
    });
    assert.equal(dom.window.document.body.textContent, "Old author|Old producer");
    await act(async () => {
      send();
      send();
      send();
    });
    assert.equal(requests.length, 4, "one refresh per consumer starts during a burst");
    assert.equal(dom.window.document.body.textContent, "Old author|Old producer");
    await act(async () => {
      requests[2].resolve(response("author", "Obsolete author"));
      requests[3].reject(new TypeError("Failed to fetch"));
    });
    assert.equal(requests.length, 6, "both success and failure honor a trailing invalidation");
    assert.equal(
      dom.window.document.body.textContent,
      "Old author|Old producer",
      "superseded answers are not published",
    );
    const trailing = requests.slice(4);
    const authorRetry = trailing.find((r) => JSON.parse(r.options.body).principals[0] === "author");
    const producerRetry = trailing.find(
      (r) => JSON.parse(r.options.body).principals[0] === "producer",
    );
    assert.ok(authorRetry, "expected trailing refresh for page authors");
    assert.ok(producerRetry, "expected trailing refresh for source authors");
    await act(async () => {
      authorRetry.resolve(response("author", "New author"));
      producerRetry.resolve(response("producer", "New producer"));
    });
    assert.equal(dom.window.document.body.textContent, "New author|New producer");
    session.identity = { principal: "other" };
    await act(async () => send());
    assert.equal(
      requests.length,
      6,
      "a session with a different reader cannot refresh the old scope",
    );
    session.identity = { principal: "reader" };
    await act(async () => send());
    assert.equal(requests.length, 8);
    // Losing scope while a refresh is in flight must not wedge future invalidations.
    session.identity = { principal: "other" };
    await act(async () => {
      requests[6].resolve(response("author", "Ignored author"));
      requests[7].reject(new TypeError("Failed to fetch"));
    });
    session.identity = { principal: "reader" };
    await act(async () => send());
    assert.equal(requests.length, 10, "refresh resumes once the matching session returns");
    await act(async () =>
      root.render(
        createElement(View, {
          pageId: "other",
          reader: "other",
          active: {
            ...session,
            pageId: "other",
            identity: { principal: "other" },
          },
        }),
      ),
    );
    assert.equal(requests[8].options.signal.aborted, true);
    assert.equal(requests[9].options.signal.aborted, true);
    await act(async () => {
      requests[8].resolve(response("author", "Stale author"));
      requests[9].resolve(response("producer", "Stale producer"));
    });
    assert.equal(dom.window.document.body.textContent, "neutral|neutral");
  } finally {
    await act(async () => root.unmount());
    assert.equal(listeners.size, 0);
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
