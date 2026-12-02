import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const bundled = await build({
  stdin: {
    contents:
      'export { Avatar, MessageAuthor } from "./CommentThreadParts.jsx"; export { ViewerProfile, CommentAuthorPictures } from "./ProfilePicture.jsx";',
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
const { Avatar, MessageAuthor, ViewerProfile, CommentAuthorPictures } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString("base64")}`
);
const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");

const kyle = { principal: "user:t:kyle", displayName: "Kyle Kelley" };
const render = (author) => renderToStaticMarkup(createElement(Avatar, { author }));
const badge = (html) =>
  html.match(/<span class="comment-avatar-badge[^"]*">(.*?)<\/span>/)?.[0] ?? "";

const acting = (extra) => ({ ...kyle, driver: "Agent", actor: { id: "019e2a77-agent" }, ...extra });

test("an agent's avatar is generic, badged with the person it acts for, and titled by its verified id", () => {
  const html = render(acting());
  assert.match(html, /comment-avatar comment-avatar-agent/);
  assert.equal(badge(html), '<span class="comment-avatar-badge">K</span>');
  assert.match(html, /title="Agent 019e2a on behalf of Kyle Kelley"/);
  // No brand mark, harness or model is drawn: those were a client's word.
  assert.doesNotMatch(html, /agent-mark/);
});

test("a client's own harness, model and agent labels change nothing in the avatar", () => {
  const plain = render(acting());
  for (const extra of [
    { driver: "Kilo", agent: { name: "Kilo", model: "claude-opus-5.5" } },
    { driver: "Claude Code", agent: { model: "gpt-5" } },
    { driver: "Some harness", agent: { name: "Rel" } },
  ])
    assert.equal(render(acting(extra)), plain, JSON.stringify(extra));
});

test("an author with no verified actor is a person, whatever the driver says", () => {
  for (const driver of ["Kilo", "Agent", "API", "Browser", "Claude Code", undefined]) {
    const html = render({ ...kyle, driver, agent: { name: "Kilo", model: "claude-opus-5.5" } });
    assert.doesNotMatch(html, /comment-avatar-agent/, String(driver));
    assert.equal(badge(html), "", String(driver));
    assert.match(html, /title="Kyle Kelley"/);
  }
  // A malformed actor is not an agent either.
  for (const actor of [{}, { id: "" }, { id: 7 }, "agent", null])
    assert.doesNotMatch(render({ ...kyle, actor }), /comment-avatar-agent/);
});

test("the byline names the verified agent once, and keeps 'for Kyle'", () => {
  const html = renderToStaticMarkup(
    createElement(MessageAuthor, {
      message: { author: acting({ agent: { name: "Kilo", model: "claude-opus-5.5" } }) },
      now: Date.now(),
    }),
  );
  assert.doesNotMatch(html, /via Kilo|claude-opus/);
  assert.match(html, /<strong>Agent 019e2a<\/strong>/);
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
  // An agent acting for the person is not the person's own comment, however
  // the request arrived.
  assert.doesNotMatch(renderWithViewer(acting()), /pictures\/portrait/);
  assert.match(render({ ...kyle, driver: "Browser" }), />KK</);
});

test("a reader sees the verified picture for a different comment author", () => {
  const url = "https://issuer.example/pictures/author";
  const pictures = new Map([[kyle.principal, url]]);
  const byline = (author) =>
    renderToStaticMarkup(
      createElement(
        ViewerProfile.Provider,
        { value: { principal: "reader" } },
        createElement(
          CommentAuthorPictures.Provider,
          { value: pictures },
          createElement(Avatar, { author }),
        ),
      ),
    );
  assert.match(
    byline({ ...kyle, driver: "Browser" }),
    /src="https:\/\/issuer.example\/pictures\/author"/,
  );
  // An agent acting for that person is not the person: no picture, whatever
  // label the request carried.
  assert.doesNotMatch(byline(acting()), /<img[^>]+pictures\/author/);
  assert.match(byline({ ...kyle, principal: "other" }), />KK</);
});
