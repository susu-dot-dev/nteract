import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { createPageData, initializePage, orderedBlockIds } from "../model/page.ts";
import { projectComments } from "../model/comments.ts";
import { comment, newCommentsDoc } from "../model/comments-test-support.mjs";
import {
  attribution,
  bylineText,
  byDocumentOrder,
  initials,
  messageRuns,
  modelLabel,
  modelNote,
  plainText,
  relativeTime,
  threadLocation,
  threadTitle,
} from "./comment-thread-display.ts";
import { resetLiveProfiles, setLiveProfile } from "./profile-names.ts";

test("a bold lead-in becomes the title; otherwise the first sentence does", () => {
  assert.deepEqual(threadTitle("**CI handoff:** #4821 is pushed at `458706f86`."), {
    title: "CI handoff",
    lead: true,
  });
  assert.deepEqual(
    threadTitle("**Resumed at Kyle's request, 02:40 UTC.** Two implementation agents"),
    { title: "Resumed at Kyle's request, 02:40 UTC", lead: true },
  );
  assert.deepEqual(
    threadTitle(
      "Should this be a hard gate in the workflow instead of a checklist item? Easy to miss.",
    ),
    {
      title: "Should this be a hard gate in the workflow instead of a checklist item?",
      lead: false,
    },
  );
  assert.deepEqual(threadTitle("Read-only Wrangler login is fine for now. Don't request"), {
    title: "Read-only Wrangler login is fine for now",
    lead: false,
  });
  assert.equal(threadTitle("x".repeat(300)).title.length, 100);
  assert.ok(threadTitle("x".repeat(300)).title.endsWith("…"));
  assert.deepEqual(threadTitle(""), { title: "", lead: false });
  assert.equal(threadTitle("**  **not a lead").lead, false, "an empty lead-in is ordinary text");
  assert.equal(
    threadTitle("- [ ] Check [the docs](https://x.test) *now*").title,
    "Check the docs now",
  );
});

test("plain text drops Markdown syntax but keeps words", () => {
  assert.equal(
    plainText("## Hi\n> **bold** and `code` and <mark>lit</mark>"),
    "Hi bold and code and lit",
  );
  assert.equal(plainText("a\\*b"), "a*b");
});

test("people and agents read differently, with the full form kept for tooltips", () => {
  const person = attribution({ principal: "a:1", displayName: "Ada Lovelace", driver: "Browser" });
  assert.equal(person.agent, false);
  assert.equal(person.name, "Ada Lovelace");
  assert.equal(person.label, "Ada Lovelace");
  assert.equal(person.initials, "AL");
  assert.match(person.color, /^#/);
  const agent = attribution({ principal: "a:2", displayName: "Kyle Kelley", driver: "Kilo" });
  assert.deepEqual(
    [agent.agent, agent.name, agent.onBehalfOf, agent.label, agent.personInitials],
    [true, "Kilo", "Kyle", "Kilo on behalf of Kyle Kelley", "KK"],
  );
  assert.equal(attribution(undefined).name, "Collaborator");
  assert.equal(initials("claude-code"), "CC");
  assert.equal(initials(""), "?");
});

test("a human author's byline prefers the live person name, falling back to the stored snapshot", (t) => {
  t.after(() => resetLiveProfiles());
  resetLiveProfiles();
  const author = { principal: "a:1", displayName: "Ada Lovelace", driver: "Browser" };
  // No live profile yet: the stored snapshot's displayName is the fallback,
  // exactly as before this wiring.
  const before = attribution(author);
  assert.equal(before.agent, false);
  assert.equal(before.name, "Ada Lovelace");
  assert.equal(before.person, "Ada Lovelace");
  assert.equal(before.label, "Ada Lovelace");
  assert.equal(before.personInitials, "AL");
  // A live name from the identity provider overlays the stored snapshot.
  setLiveProfile("person:a:1", { name: "Ada K. Lovelace", picture: null });
  const live = attribution(author);
  assert.equal(live.name, "Ada K. Lovelace");
  assert.equal(live.person, "Ada K. Lovelace");
  assert.equal(live.label, "Ada K. Lovelace");
  assert.equal(live.personInitials, "AL");
  // The same overlay applies to the "on behalf of" name for an agent writing
  // for this principal, the same way agentDisplayName consults the store for
  // the agent's own name.
  const onBehalf = attribution({ ...author, driver: "Kilo" });
  assert.equal(onBehalf.agent, true);
  assert.equal(onBehalf.onBehalfOf, "Ada");
  assert.equal(onBehalf.label, "Kilo on behalf of Ada K. Lovelace");
  // A blank live name (provider answered nothing usable) still falls back to
  // the snapshot rather than showing an empty byline.
  setLiveProfile("person:a:1", { name: "   ", picture: null });
  assert.equal(attribution(author).name, "Ada Lovelace");
  // A different principal's live profile never leaks into this author's name.
  setLiveProfile("person:a:2", { name: "Someone Else", picture: null });
  assert.equal(attribution(author).name, "Ada Lovelace");
});

test("an older snapshot displayName equal to the author's own principal is shown as is", (t) => {
  t.after(() => resetLiveProfiles());
  resetLiveProfiles();
  // Legacy snapshots may contain the principal as displayName and are read as
  // stored when no live profile is available.
  const principal = "user:authsu:01a24e48";
  const selfNamed = { principal, displayName: principal, driver: "Browser" };
  const person = attribution(selfNamed);
  assert.equal(person.agent, false);
  assert.equal(person.name, principal);
  assert.equal(person.person, principal);
  assert.equal(person.label, principal);
  const agentOwner = { ...selfNamed, driver: "Agent" };
  const owned = attribution(agentOwner);
  assert.equal(owned.agent, true);
  assert.equal(owned.person, principal);
  assert.equal(owned.onBehalfOf, principal);
  assert.equal(owned.label, `Agent on behalf of ${principal}`);
  // A live profile for the same principal overlays the stored snapshot.
  setLiveProfile(`person:${principal}`, { name: "Anil", picture: null });
  assert.equal(attribution(selfNamed).name, "Anil");
  assert.equal(attribution(agentOwner).onBehalfOf, "Anil");
  resetLiveProfiles();
  assert.equal(
    attribution({ principal, displayName: "Note: Draft", driver: "Browser" }).name,
    "Note: Draft",
  );
  assert.equal(
    attribution({ principal, displayName: "user:authsu:someone-else", driver: "Browser" }).name,
    "user:authsu:someone-else",
  );
});

test("a verified agent's byline reads <agent> for <owner's live first name>, the owner's own principal included", (t) => {
  t.after(() => resetLiveProfiles());
  resetLiveProfiles();
  const owner = "user:authsu:owner-1";
  const other = "user:authsu:owner-2"; // a different account's agent
  const ownerAuthor = {
    principal: owner,
    displayName: "Owner One",
    driver: "Agent",
    actor: { id: "019e2a999999" },
  };
  const otherAuthor = {
    principal: other,
    displayName: "Owner Two",
    driver: "Agent",
    actor: { id: "019e2b000000" },
  };
  // Without live profiles, the stored names supply the bylines.
  assert.equal(bylineText(ownerAuthor), "Agent 019e2a for Owner");
  assert.equal(bylineText(otherAuthor), "Agent 019e2b for Owner");
  // A live profile for the owner overlays the stored snapshot the same way
  // whether the owner is the account reading the thread or another account.
  setLiveProfile(`person:${owner}`, { name: "Ada Lovelace", picture: null });
  assert.equal(bylineText(ownerAuthor), "Agent 019e2a for Ada");
  setLiveProfile(`person:${other}`, { name: "Bob Ng", picture: null });
  assert.equal(bylineText(otherAuthor), "Agent 019e2b for Bob");
  // Each overlay is keyed by its own owner's principal, not leaked across.
  assert.equal(bylineText(ownerAuthor), "Agent 019e2a for Ada");
});

test("relative times step from minutes to days to dates", () => {
  const now = Date.parse("2026-11-05T05:55:00Z");
  assert.equal(relativeTime("2026-11-05T05:54:30Z", now), "now");
  assert.equal(relativeTime("2026-11-05T05:43:00Z", now), "12m");
  assert.equal(relativeTime("2026-11-05T02:40:00Z", now), "3h");
  assert.equal(relativeTime("2026-11-02T05:55:00Z", now), "3d");
  assert.notEqual(relativeTime("2026-10-01T05:55:00Z", now), "");
  assert.equal(relativeTime("not a time", now), "");
});

test("consecutive messages from one author within five minutes share a run", () => {
  const kyle = { principal: "k", displayName: "Kyle Kelley", driver: "Browser" };
  const kilo = { principal: "k", displayName: "Kyle Kelley", driver: "Kilo" };
  const runs = messageRuns([
    { id: 1, author: kyle, createdAt: "2026-11-05T05:41:00Z" },
    { id: 2, author: kyle, createdAt: "2026-11-05T05:44:00Z" },
    { id: 3, author: kilo, createdAt: "2026-11-05T05:45:00Z" },
    { id: 4, author: kyle, createdAt: "2026-11-05T05:46:00Z" },
    { id: 5, author: kyle, createdAt: "2026-11-05T06:00:00Z" },
  ]);
  assert.deepEqual(
    runs.map((run) => run.messages.map((m) => m.id)),
    [[1, 2], [3], [4], [5]],
  );
});

function fixture() {
  let doc = A.from(createPageData({ pageId: "page_display", title: "Focus" }));
  doc = A.change(doc, (d) =>
    initializePage(
      d,
      [
        "Intro before any heading.",
        "",
        "## Tonight: execute in stages",
        "",
        "**Execution update:** Kyle authorized live infrastructure.",
        "",
        "### Parallel preparation",
        "",
        "| Lane | Gate |",
        "| --- | --- |",
        "| Infrastructure | Both SSM records report ConnectionLost |",
        "",
        "## Next: administration and design",
        "",
        "- [ ] Inventory lab1/node2 SSM registration",
        "- [ ] Decide the Cloudflare deployment design",
      ].join("\n"),
    ),
  );
  const id = orderedBlockIds(doc)[0];
  const identity = { principal: "account:k", displayName: "Kyle Kelley", driver: "Kilo" };
  let comments = newCommentsDoc();
  const add = (input) => {
    comments = comment(doc, comments, { action: "add", block_id: id, ...input }, identity).comments;
  };
  add({ body: "Decide soon", selected_text: "Decide the Cloudflare deployment design" });
  add({ body: "Intro note", selected_text: "Intro before" });
  add({ body: "SSM?", selected_text: "ConnectionLost" });
  add({ body: "**Execution:** noted", selected_text: "Execution update" });
  add({ body: "Whole block" });
  return { doc, id, threads: projectComments(doc, comments) };
}

test("threads locate by heading path and sort in document order", () => {
  const { doc, threads } = fixture();
  const located = threads
    .filter((t) => t.target.kind === "selection")
    .map((thread) => ({ thread, ...threadLocation(doc, thread) }))
    .sort(byDocumentOrder);
  assert.deepEqual(
    located.map((l) => [l.anchor.text, l.headings]),
    [
      ["Intro before", []],
      ["Execution update", ["Tonight: execute in stages"]],
      ["ConnectionLost", ["Tonight: execute in stages", "Parallel preparation"]],
      ["Decide the Cloudflare deployment design", ["Next: administration and design"]],
    ],
  );
});

test("a block comment names the block; a removed block reads as detached", () => {
  const { doc, threads } = fixture();
  const block = threads.find((t) => t.target.kind === "block");
  const location = threadLocation(doc, block);
  assert.equal(location.anchor.kind, "block");
  assert.equal(location.anchor.label, "Paragraph");
  const gone = threadLocation(doc, { ...block, target: { kind: "block", blockId: "missing" } });
  assert.deepEqual(gone.anchor, { kind: "detached", blockSurvives: false });
  assert.ok(gone.order[0] > location.order[0], "missing blocks sort last");
  const detached = threadLocation(doc, {
    target: { kind: "selection", anchor: { blockId: block.target.blockId } },
    selectionContext: { status: "detached" },
  });
  assert.deepEqual(detached.anchor, { kind: "detached", blockSurvives: true });
});

test("threadPreview continues after a lead-in or first sentence", async () => {
  const { threadPreview } = await import("./comment-thread-display.ts");
  assert.equal(threadPreview("**CI handoff:** #4821 is pushed."), "#4821 is pushed.");
  assert.equal(
    threadPreview("Is March realistic? The queue has 40 items."),
    "The queue has 40 items.",
  );
  assert.equal(threadPreview("One sentence only"), "");
});

test("passageExcerpt keeps the paragraph around a passage and clips at words", async () => {
  const { passageExcerpt } = await import("./comment-thread-display.ts");
  const text = "Heading\ufffcThe plan moves the launch to March and keeps the beta open.\ufffcNext";
  const from = text.indexOf("launch"),
    to = from + "launch to March".length;
  const rich = { format: "automerge-rich-text-v1" };
  const doc = { blocks: { b: { ...rich, richText: text } } };
  const thread = {
    target: { kind: "selection" },
    selectionContext: {
      status: "attached",
      text: "launch to March",
      start: { blockId: "b", offsetUtf16: from },
      end: { blockId: "b", offsetUtf16: to },
    },
  };
  assert.deepEqual(passageExcerpt(doc, thread), {
    before: "The plan moves the ",
    passage: "launch to March",
    after: " and keeps the beta open.",
  });
  const clipped = passageExcerpt(doc, thread, { before: 8, after: 10 });
  assert.equal(clipped.before, "…the ");
  assert.equal(clipped.after, " and…");
  assert.equal(
    passageExcerpt(doc, {
      target: { kind: "selection" },
      selectionContext: { status: "detached" },
    }),
    null,
  );
  assert.deepEqual(
    passageExcerpt(
      { blocks: { t: { ...rich, richText: "a\ufffcb" } } },
      { target: { kind: "block", blockId: "t" } },
    ).passage,
    "a b",
  );
  // A block without rich text is in a form this build doesn't read.
  assert.equal(
    passageExcerpt(
      { blocks: { t: { markdown: "| a | b |" } } },
      { target: { kind: "block", blockId: "t" } },
    ),
    null,
  );
});

test("replyAuthors lists distinct repliers, newest first", async () => {
  const { replyAuthors } = await import("./comment-thread-display.ts");
  const a = { principal: "a", displayName: "Ada", driver: "Browser" };
  const k = { principal: "k", displayName: "Kyle", driver: "Kilo" };
  const msgs = [{ author: a }, { author: k }, { author: a }, { author: k }];
  assert.deepEqual(
    replyAuthors(msgs).map((x) => x.displayName),
    ["Kyle", "Ada"],
  );
});

test("an agent's own name leads the byline, with the harness after via", () => {
  const base = { principal: "a:2", displayName: "Kyle Kelley", driver: "Kilo" };
  assert.equal(bylineText(base), "Kilo for Kyle");
  assert.equal(
    bylineText({ ...base, agent: { name: "release agent" } }),
    "release agent via Kilo for Kyle",
  );
  const both = attribution({ ...base, agent: { name: "release agent", model: "gpt-5" } });
  assert.equal(
    bylineText({ ...base, agent: { name: "release agent", model: "gpt-5" } }),
    "release agent via Kilo for Kyle",
  );
  assert.equal(both.label, "release agent via Kilo on behalf of Kyle Kelley");
  assert.equal(modelNote(both), "Model reported by the client: gpt-5");
  assert.equal(modelNote(attribution(base)), null);
  // A model alone changes only the tooltip.
  const modelOnly = { ...base, agent: { model: "gpt-5" } };
  assert.equal(bylineText(modelOnly), "Kilo for Kyle");
  assert.equal(modelNote(attribution(modelOnly)), "Model reported by the client: gpt-5");
  // A person's byline ignores any agent field; labels stay plain strings.
  const person = { principal: "a:1", displayName: "Ada Lovelace", driver: "Browser" };
  assert.equal(bylineText({ ...person, agent: { name: "x" } }), "Ada Lovelace");
  assert.equal(bylineText({ ...base, agent: { name: 7, model: {} } }), "Kilo for Kyle");
  const markup = attribution({ ...base, agent: { name: "<img src=x onerror=1>" } });
  assert.equal(markup.name, "<img src=x onerror=1>");
  // Different agent names under one account and harness are different authors.
  assert.notEqual(
    attribution({ ...base, agent: { name: "A" } }).key,
    attribution({ ...base, agent: { name: "B" } }).key,
  );
});

test("an agent named for its own harness shows the name once", () => {
  const base = { principal: "a:2", displayName: "Kyle Kelley", driver: "Kilo" };
  for (const name of ["Kilo", "kilo", " KILO "]) {
    const who = attribution({ ...base, agent: { name, model: "claude-opus-5.5" } });
    assert.equal(who.via, null);
    assert.equal(bylineText({ ...base, agent: { name } }), `${name.trim()} for Kyle`);
    assert.equal(who.label, `${name.trim()} on behalf of Kyle Kelley`);
  }
  assert.equal(
    bylineText({ ...base, agent: { name: "Kilo reviewer" } }),
    "Kilo reviewer via Kilo for Kyle",
  );
});

test("the model shows as a byline label only when the client asserted one", () => {
  const base = { principal: "a:2", displayName: "Kyle Kelley", driver: "Kilo" };
  assert.equal(
    modelLabel(attribution({ ...base, agent: { name: "Rev", model: "gpt-5" } })),
    "gpt-5",
  );
  assert.equal(modelLabel(attribution({ ...base, agent: { name: "Rev" } })), null);
  assert.equal(modelLabel(attribution(base)), null);
  // A person's message never shows an asserted model.
  const person = { principal: "a:1", displayName: "Ada", driver: "Browser", agent: { model: "m" } };
  assert.equal(modelLabel(attribution(person)), null);
  // The long value stays whole in data; CSS truncates it.
  const long = "m".repeat(120);
  assert.equal(modelLabel(attribution({ ...base, agent: { model: long } })), long);
});
