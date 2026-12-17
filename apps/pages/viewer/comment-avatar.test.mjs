import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const bundled = await build({
  stdin: {
    contents:
      'export { Avatar, MessageAuthor } from "./CommentThreadParts.tsx"; export { ViewerProfile, CommentAuthorPictures } from "./ProfilePicture.tsx"; export { resetLiveProfiles, setLiveProfile } from "./profile-names.ts";',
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
const {
  Avatar,
  MessageAuthor,
  ViewerProfile,
  CommentAuthorPictures,
  resetLiveProfiles,
  setLiveProfile,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString("base64")}`
);
const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");

const kyle = { principal: "user:t:kyle", displayName: "Kyle Kelley" };
const render = (author) => renderToStaticMarkup(createElement(Avatar, { author }));
const badge = (html) =>
  html.match(/<span class="comment-avatar-badge[^"]*">(.*?)<\/span>/)?.[0] ?? "";

beforeEach(() => resetLiveProfiles());

test("an agent's avatar shows its harness, with the reported model's mark as the badge", () => {
  const html = render({
    ...kyle,
    driver: "Kilo",
    agent: { name: "Kilo", model: "claude-opus-5.5" },
  });
  assert.match(html, /agent-mark-kilo/);
  assert.match(badge(html), /comment-avatar-badge-mark/);
  assert.match(badge(html), /agent-mark-claude/);
  assert.match(
    html,
    /title="Kilo on behalf of Kyle Kelley\nModel reported by the client: claude-opus-5.5"/,
  );
});

test("the badge falls back to the person's initial", () => {
  // No model, a model with no mark, and a model whose mark is already the avatar.
  for (const agent of [undefined, { model: "llama-4" }]) {
    const html = render({ ...kyle, driver: "Kilo", agent });
    assert.equal(badge(html), '<span class="comment-avatar-badge">K</span>');
  }
  const claudeCode = render({
    ...kyle,
    driver: "Claude Code",
    agent: { model: "claude-opus-5.5" },
  });
  assert.match(claudeCode, /agent-mark-claude/);
  assert.equal(badge(claudeCode), '<span class="comment-avatar-badge">K</span>');
});

test("an agent with no harness mark still gets the model badge; a person gets none", () => {
  const html = render({ ...kyle, driver: "Some harness", agent: { model: "gpt-5" } });
  assert.match(badge(html), /agent-mark-openai/);
  assert.equal(badge(render({ ...kyle, driver: "Browser", agent: { model: "gpt-5" } })), "");
});

test("the byline names an agent called after its harness once, and keeps 'for Kyle'", () => {
  const html = renderToStaticMarkup(
    createElement(MessageAuthor, {
      message: {
        author: { ...kyle, driver: "Kilo", agent: { name: "Kilo", model: "claude-opus-5.5" } },
      },
      now: Date.now(),
    }),
  );
  assert.doesNotMatch(html, /via Kilo/);
  assert.match(html, /<strong>Kilo<\/strong>/);
  assert.match(html, />for Kyle</);
});

test("the viewer can use their own session picture without a Page lookup", () => {
  const viewer = { ...kyle, picture: "https://issuer.example/pictures/portrait" };
  const renderWithViewer = (author) =>
    renderToStaticMarkup(
      createElement(ViewerProfile.Provider, { value: viewer }, createElement(Avatar, { author })),
    );
  assert.match(
    renderWithViewer({ ...kyle, driver: "Browser" }),
    /src="https:\/\/issuer.example\/pictures\/portrait"/,
  );
  assert.doesNotMatch(
    renderWithViewer({ ...kyle, principal: "another", driver: "Browser" }),
    /<img/,
  );
  assert.doesNotMatch(renderWithViewer({ ...kyle, driver: "Kilo" }), /pictures\/portrait/);
  assert.match(render({ ...kyle, driver: "Browser" }), />KK</);
});

test("a reader sees the live identity-provider picture for a different comment author (profile-names.ts), not an agent's", () => {
  const url = "https://issuer.example/pictures/author";
  setLiveProfile(`person:${kyle.principal}`, { name: null, picture: url });
  const byline = (author) =>
    renderToStaticMarkup(
      createElement(
        ViewerProfile.Provider,
        { value: { principal: "reader" } },
        createElement(Avatar, { author }),
      ),
    );
  assert.match(
    byline({ ...kyle, driver: "Browser" }),
    /src="https:\/\/issuer.example\/pictures\/author"/,
  );
  assert.doesNotMatch(byline({ ...kyle, driver: "Kilo" }), /<img[^>]+pictures\/author/);
  assert.match(byline({ ...kyle, principal: "other" }), />KK</);
});

test("an authsu person's avatar renders the live picture fed by profile-names.ts", () => {
  const url = "https://auth.susu.dev/picture/sprite?variant=courier";
  setLiveProfile("person:user:authsu:ada", { name: "Ada Lovelace", picture: url });
  const html = renderToStaticMarkup(
    createElement(
      ViewerProfile.Provider,
      { value: { principal: "reader" } },
      createElement(Avatar, {
        author: { principal: "user:authsu:ada", displayName: "Ada Lovelace", driver: "Browser" },
      }),
    ),
  );
  assert.match(html, new RegExp(`src="${url.replace(/[.?]/g, "\\$&")}"`));
  // The viewer's own picture still comes from ViewerProfile, never this store.
  const ownHtml = renderToStaticMarkup(
    createElement(
      ViewerProfile.Provider,
      { value: { principal: "user:authsu:ada", picture: null } },
      createElement(Avatar, {
        author: { principal: "user:authsu:ada", displayName: "Ada Lovelace", driver: "Browser" },
      }),
    ),
  );
  assert.doesNotMatch(ownHtml, /<img/);
});

test("a verified agent's avatar renders its live picture (profile-names.ts), keyed by owner and actor id", () => {
  const url = "https://auth.susu.dev/picture/sprite?variant=robot";
  setLiveProfile(`agent:${kyle.principal}:agent-7`, { name: "Release Agent", picture: url });
  const html = render({
    ...kyle,
    driver: "Agent",
    actor: { id: "agent-7" },
  });
  assert.match(html, new RegExp(`src="${url.replace(/[.?]/g, "\\$&")}"`));
  // A different actor id for the same owner gets nothing.
  const other = render({ ...kyle, driver: "Agent", actor: { id: "agent-8" } });
  assert.doesNotMatch(other, /<img/);
});

test("a custom agent persona icon renders inside the colored agent avatar with driver/model badge fallback", () => {
  const standalone = render({
    ...kyle,
    driver: "Voice Scribe",
    agent: { name: "Voice Scribe", icon: "mic" },
  });
  assert.match(standalone, /comment-avatar-agent/);
  assert.doesNotMatch(standalone, /comment-avatar-mark/);
  assert.match(standalone, /agent-icon-mic/);
  assert.equal(badge(standalone), '<span class="comment-avatar-badge">K</span>');

  const viaKilo = render({
    ...kyle,
    driver: "Kilo",
    agent: { name: "Voice Scribe", icon: "mic" },
  });
  assert.match(viaKilo, /agent-icon-mic/);
  assert.match(badge(viaKilo), /comment-avatar-badge-mark/);
  assert.match(badge(viaKilo), /agent-mark-kilo/);

  const viaKiloWithModel = render({
    ...kyle,
    driver: "Kilo",
    agent: { name: "Voice Scribe", model: "claude-opus-5.5", icon: "mic" },
  });
  assert.match(viaKiloWithModel, /agent-icon-mic/);
  assert.match(badge(viaKiloWithModel), /agent-mark-claude/);

  // Unknown icons fall back cleanly, and browser/verified-actor authors ignore asserted icons.
  const unknown = render({
    ...kyle,
    driver: "Kilo",
    agent: { name: "Voice Scribe", icon: "not-in-catalog" },
  });
  assert.match(unknown, /agent-mark-kilo/);
  assert.doesNotMatch(unknown, /agent-icon-/);

  const browser = render({ ...kyle, driver: "Browser", agent: { icon: "mic" } });
  assert.doesNotMatch(browser, /agent-icon-/);

  const verifiedActor = render({
    ...kyle,
    driver: "Agent",
    actor: { id: "agent-7" },
    agent: { name: "Spoof", icon: "mic" },
  });
  assert.doesNotMatch(verifiedActor, /agent-icon-/);
});

test("a registered agent avatar takes precedence over persona icons and driver marks on comments", () => {
  const avatarPath = `/api/agent-avatars/av_${"A".repeat(22)}`;
  const pictures = new Map([
    [`${kyle.principal}\0voice-scribe`, avatarPath],
    [`${kyle.principal}\0evil-bot`, "https://evil.example/a.png"],
  ]);
  const renderWithPictures = (author) =>
    renderToStaticMarkup(
      createElement(
        CommentAuthorPictures.Provider,
        { value: pictures },
        createElement(Avatar, { author }),
      ),
    );

  const html = renderWithPictures({
    ...kyle,
    driver: "Kilo",
    agent: { name: "Voice Scribe", icon: "mic" },
  });
  assert.match(html, /class="comment-avatar-picture"/);
  assert.match(html, new RegExp(`src="${avatarPath}"`));
  assert.doesNotMatch(html, /agent-icon-mic/);
  assert.match(badge(html), /agent-mark-kilo/);

  // External URLs in the map are rejected and fall back to icon/initials.
  const external = renderWithPictures({
    ...kyle,
    driver: "pages-harness",
    agent: { name: "Evil Bot", icon: "bot" },
  });
  assert.doesNotMatch(external, /evil\.example/);
  assert.match(external, /agent-icon-bot/);

  // Verified actors ignore registered agent avatars: their picture, if any,
  // comes from the live profile store instead (profile-names.ts), and none
  // is set here.
  const actor = renderWithPictures({
    ...kyle,
    driver: "Agent",
    actor: { id: "agent-7" },
    agent: { name: "Voice Scribe" },
  });
  assert.doesNotMatch(actor, /agent-avatars/);
  assert.doesNotMatch(actor, /<img/);
});
