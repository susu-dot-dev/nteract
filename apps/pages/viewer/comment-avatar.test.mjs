import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const bundled = await build({
  stdin: {
    contents:
      'export { Avatar, MessageAuthor } from "./CommentThreadParts.tsx"; export { SubjectProfilesContext, ViewerProfile } from "./ProfilePicture.tsx";',
    resolveDir: fileURLToPath(new URL(".", import.meta.url)),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  jsx: "automatic",
  loader: { ".css": "empty" },
  plugins: [
    {
      name: "external",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, ({ path }) => ({
          path: pathToFileURL(require.resolve(path)).href,
          external: true,
        }));
      },
    },
  ],
});
const { Avatar, MessageAuthor, SubjectProfilesContext, ViewerProfile } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString("base64")}`
);
const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const author = { principal: "user:a", displayName: "Old name", driver: "Browser" };
const profiles = {
  users: {
    "user:a": {
      displayName: "Current name",
      pictureUrl: "https://example.test/person",
      removed: false,
    },
  },
  agents: {
    "agent:authsu:abc": {
      displayName: "Current agent",
      pictureUrl: "https://example.test/agent",
      removed: false,
    },
  },
};
const render = (component, value = profiles) =>
  renderToStaticMarkup(createElement(SubjectProfilesContext.Provider, { value }, component));

test("comments use table names and pictures, not saved or session snapshots", () => {
  assert.match(render(createElement(MessageAuthor, { message: { author } })), /Current name/);
  assert.match(render(createElement(Avatar, { author })), /https:\/\/example.test\/person/);
  const missing = renderToStaticMarkup(
    createElement(
      ViewerProfile.Provider,
      { value: { principal: author.principal, picture: "https://example.test/session" } },
      createElement(Avatar, { author }),
    ),
  );
  assert.doesNotMatch(missing, /Old name|example.test\/session|<img/);
  assert.match(missing, /Collaborator/);
});

test("canonical and legacy verified actors use the current agent profile", () => {
  for (const id of ["abc", "agent:authsu:abc"]) {
    const agent = { ...author, driver: "Agent", actor: { id }, agent: { name: "Spoof" } };
    assert.match(
      render(createElement(MessageAuthor, { message: { author: agent } })),
      /Current agent/,
    );
    assert.match(render(createElement(Avatar, { author: agent })), /https:\/\/example.test\/agent/);
  }
});

test("model badges and person initials remain available without a registered agent appearance", () => {
  const agent = {
    ...author,
    driver: "Kilo",
    agent: { name: "Snapshot", model: "claude-opus-5.5" },
  };
  const html = render(createElement(Avatar, { author: agent }));
  assert.match(html, /comment-avatar-agent/);
  assert.match(html, /comment-avatar-badge-mark/);
  assert.match(html, /agent-mark-claude/);
  assert.match(html, /Model reported by the client: claude-opus-5.5/);
  assert.doesNotMatch(html, /Snapshot|example.test\/person/);
  const noKnownModel = render(
    createElement(Avatar, { author: { ...agent, agent: { model: "unknown" } } }),
  );
  assert.match(noKnownModel, /<span class="comment-avatar-badge">C<\/span>/);
  assert.doesNotMatch(render(createElement(Avatar, { author })), /comment-avatar-badge/);
});

test("bylines keep agent delegation and profile pictures suppress the referrer", () => {
  const agent = { ...author, driver: "Agent", actor: { id: "abc" } };
  const byline = render(createElement(MessageAuthor, { message: { author: agent } }));
  assert.match(byline, /<strong>Current agent<\/strong>/);
  assert.match(byline, />for Current</);
  assert.match(byline, /aria-label="on behalf of Current name"/);
  const avatar = render(createElement(Avatar, { author: agent }));
  assert.match(avatar, /referrerPolicy="no-referrer"|referrerpolicy="no-referrer"/);
  assert.match(avatar, /class="comment-avatar-picture"/);
});

test("missing or malformed profiles never borrow the viewer's image or asserted agent icon", () => {
  const agent = { ...author, driver: "Kilo", agent: { icon: "mic", name: "Old persona" } };
  const html = render(createElement(Avatar, { author: agent }), { users: {}, agents: {} });
  assert.doesNotMatch(html, /<img|agent-icon-mic|Old persona/);
  assert.match(html, /Agent on behalf of Collaborator/);
});

test("unverified agents render registered agentAvatars and reject non-avatar URLs", () => {
  const validPath = `/api/agent-avatars/av_${"A".repeat(22)}`;
  const unverified = { ...author, driver: "Kilo", agent: { name: "Voice Scribe" } };
  const html = render(createElement(Avatar, { author: unverified }), {
    ...profiles,
    agentAvatars: { "user:a\0voice-scribe": validPath },
  });
  assert.match(html, /comment-avatar-agent-image/);
  assert.match(html, new RegExp(validPath));

  // External / non-canonical URLs are ignored.
  const unsafe = render(createElement(Avatar, { author: unverified }), {
    ...profiles,
    agentAvatars: { "user:a\0voice-scribe": "https://evil.example/a.png" },
  });
  assert.doesNotMatch(unsafe, /<img|evil\.example/);

  // Verified agents never borrow an unverified registered avatar.
  const verified = {
    ...author,
    driver: "Agent",
    actor: { id: "missing" },
    agent: { name: "Voice Scribe" },
  };
  const verifiedHtml = render(createElement(Avatar, { author: verified }), {
    ...profiles,
    agentAvatars: { "user:a\0voice-scribe": validPath },
  });
  assert.doesNotMatch(verifiedHtml, new RegExp(validPath));
});
