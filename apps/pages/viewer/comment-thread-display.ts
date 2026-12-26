// Display-only readings of a comment thread for the comments UI: a title, who
// wrote each message, and when. Nothing here writes to a document or imports
// Automerge; document-anchored location reading lives in
// comment-thread-location.ts. Stored Markdown stays exactly as written.
import { isAgentAuthor } from "../model/comment-actor.ts";
import { actorIdOf, agentDisplayName } from "./agent-identity.ts";
import { presenceColor } from "./presence-color.ts";
import type { SubjectProfiles } from "./comment-author-pictures.ts";
import { subjectAgentProfile } from "./response-values.ts";

export type CommentAuthor =
  | {
      principal?: string;
      displayName?: string;
      driver?: string;
      actor?: { id?: unknown } | null;
      agent?: { name?: unknown; model?: unknown; icon?: unknown } | null;
    }
  | null
  | undefined;
export type CommentAttribution = {
  agent: boolean;
  name: string;
  person: string;
  onBehalfOf: string | null;
  via: string | null;
  model: string | null;
  icon: string | null;
  label: string;
  initials: string;
  personInitials: string;
  color: string;
  foreground: string;
  key: string;
};
export type SelectionPoint = {
  blockId: string;
  offsetUtf16: number;
};
export type ThreadSelectionContext = {
  status: string;
  text?: string;
  start?: SelectionPoint;
  end?: SelectionPoint;
};
export type ThreadTargetLike = {
  kind?: string;
  blockId?: string;
  anchor?: { blockId?: string };
};
export type ThreadLike =
  | {
      target?: ThreadTargetLike | null;
      selectionContext?: ThreadSelectionContext | null;
    }
  | null
  | undefined;
export type CommentDisplayDoc =
  | {
      readonly blocks?: Readonly<Record<string, { position?: unknown; richText?: unknown }>>;
    }
  | null
  | undefined;

export const TITLE_MAX = 100;

const ellipsis = (text: string, max: number): string =>
  text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;

/**
 * Markdown reduced to readable text for a title or preview.
 */
export function plainText(markdown: unknown): string {
  return String(markdown ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?mark[^>]*>/g, "")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=[^\w*]|$)/g, "$1$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!$<>|~])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A thread's title from its first message. Agent updates usually open with a
 * bold lead-in ("**CI handoff:** …"); that lead-in is the title. Otherwise the
 * title is the first sentence, up to TITLE_MAX characters. `lead` says the
 * title came from a lead-in.
 */
export function threadTitle(markdown: unknown): { title: string; lead: boolean } {
  const source = String(markdown ?? "").trimStart();
  const lead = /^(\*\*|__)(?!\s)([^\n]+?)(?<!\s)\1/.exec(source);
  if (lead) {
    const title = plainText(lead[2]).replace(/[\s:.,;—–-]+$/u, "");
    if (title) return { title: ellipsis(title, TITLE_MAX), lead: true };
  }
  const text = plainText(source);
  if (!text) return { title: "", lead: false };
  const sentence = /^(.+?[.!?])(?=\s|$)/u.exec(text)?.[1] ?? text;
  return { title: ellipsis(sentence.replace(/\.$/, ""), TITLE_MAX), lead: false };
}

const firstName = (name: string) => name.split(/\s+/)[0] || name;
const label = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

export function initials(name: unknown): string {
  const words = String(name ?? "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

/** Render host-accepted identities using only the reader's profile response. */
export function attribution(
  author: CommentAuthor,
  profiles?: SubjectProfiles | null,
): CommentAttribution {
  const person =
    (author?.principal && profiles?.users[author.principal]?.displayName?.trim()) || "Collaborator";
  const actor = actorIdOf(author);
  const driver = actor ? "" : author?.driver?.trim() || "";
  const agent = Boolean(actor) || isAgentAuthor(author);
  const agentName = actor
    ? subjectAgentProfile(profiles, author?.principal, actor)?.displayName?.trim() ||
      agentDisplayName(actor)
    : agent
      ? "Agent"
      : null;
  const model = actor || !agent ? null : label(author?.agent?.model);
  const icon = null;
  const name = agentName ?? person;
  const via = null;
  const { background, foreground } = presenceColor(author?.principal, actor ?? driver);
  return {
    agent,
    name,
    person,
    onBehalfOf: agent ? firstName(person) : null,
    via,
    model,
    icon,
    label: agent ? `${via ? `${name} via ${via}` : name} on behalf of ${person}` : person,
    initials: initials(name),
    personInitials: initials(person),
    color: background,
    foreground,
    key: actor
      ? `${author?.principal ?? ""}/${actor}`
      : `${author?.principal ?? ""}/${driver.toLowerCase()}/${agent ? "" : person}${agent && label(author?.agent?.name) ? `/${label(author?.agent?.name)}` : ""}`,
  };
}

/**
 * The byline's words for an attribution: the name, "via Kilo" when a
 * named agent came through a driver of another name, and "for Kyle" when an
 * agent wrote it. Every byline (the panel's, the inbox row's, the text one)
 * takes its words from here.
 */
export function bylineParts(
  who: Pick<CommentAttribution, "name" | "via" | "agent" | "onBehalfOf">,
): { name: string; via: string | null; onBehalf: string | null } {
  return {
    name: who.name,
    via: who.via ? `via ${who.via}` : null,
    onBehalf: who.agent ? `for ${who.onBehalfOf}` : null,
  };
}

/**
 * The byline as text: "Ada", "Kilo for Kyle", or "Reviewer via Kilo for
 * Kyle" when the agent gave a name.
 */
export function bylineText(author: CommentAuthor): string {
  const { name, via, onBehalf } = bylineParts(attribution(author));
  return [name, via, onBehalf].filter(Boolean).join(" ");
}

/**
 * The model as the byline's muted label, or null. Drawn as text; CSS
 * truncates a long one.
 */
export const modelLabel = (who: Pick<CommentAttribution, "model">): string | null =>
  who.model ?? null;

/**
 * The model line for a tooltip, worded as the client's own report.
 */
export const modelNote = (who: Pick<CommentAttribution, "model">): string | null =>
  who.model ? `Model reported by the client: ${who.model}` : null;

/**
 * "now", "12m", "3h", "4d", then a short date.
 */
export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  const time = Date.parse(iso ?? "");
  if (!Number.isFinite(time)) return "";
  const seconds = Math.max(0, (now - time) / 1000);
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)}d`;
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function fullTime(iso: string | null | undefined): string {
  const time = Date.parse(iso ?? "");
  if (!Number.isFinite(time)) return "";
  return new Date(time).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Messages grouped into runs by one author within `windowMs`, so a run shows
 * one avatar. Each run keeps its messages in order.
 */
export function messageRuns<T extends { author?: CommentAuthor; createdAt?: string | null }>(
  messages: readonly T[],
  windowMs: number = 5 * 60 * 1000,
): Array<{ key: string; author: T["author"]; messages: T[] }> {
  const runs: Array<{ key: string; author: T["author"]; messages: T[] }> = [];
  for (const message of messages) {
    const who = attribution(message.author).key;
    const last = runs.at(-1);
    const previous = last?.messages.at(-1);
    const close =
      previous &&
      Date.parse(message.createdAt ?? "") - Date.parse(previous.createdAt ?? "") <= windowMs;
    if (last && last.key === who && close) last.messages.push(message);
    else runs.push({ key: who, author: message.author, messages: [message] });
  }
  return runs;
}

/**
 * The text after a thread's title, for a one-line preview under it.
 */
export function threadPreview(markdown: unknown): string {
  const source = String(markdown ?? "").trimStart();
  const lead = /^(\*\*|__)(?!\s)([^\n]+?)(?<!\s)\1[\s:.,;—–-]*/.exec(source);
  if (lead) return plainText(source.slice(lead[0].length));
  const text = plainText(source);
  const sentence = /^(.+?[.!?])(?=\s|$)/u.exec(text)?.[1];
  return sentence ? text.slice(sentence.length).trim() : "";
}

const BOUNDARY = /[\ufffc\n]/;

/**
 * The passage a thread points at with a little of its paragraph on either
 * side: `{ before, passage, after }`. Context stops at paragraph boundaries
 * and is cut at word breaks with an ellipsis. Block comments read the start
 * of the block as `passage`. Null when there's nothing to show.
 */
export function passageExcerpt(
  doc: CommentDisplayDoc,
  thread: ThreadLike,
  { before = 60, after = 110 }: { before?: number; after?: number } = {},
): { before: string; passage: string; after: string } | null {
  const context = thread?.selectionContext;

  const target: ThreadTargetLike = thread?.target ?? {};
  if (context?.status === "attached" && !context.start)
    return { before: "", passage: context.text ?? "", after: "" };
  if (context?.status === "attached" && context.start) {
    const block = doc?.blocks?.[context.start.blockId];
    const source = String(block?.richText ?? "");
    const from = context.start.offsetUtf16;
    const to = context.end ? context.end.offsetUtf16 : from;
    const passageText = context.text ?? "";
    if ("cells" in target || !source || to > source.length)
      return { before: "", passage: passageText, after: "" };
    let head = source.slice(0, from);
    head = head.slice(Math.max(...[...head].map((c, i) => (BOUNDARY.test(c) ? i + 1 : 0)), 0));
    let tail = source.slice(to);
    const stop = tail.search(BOUNDARY);
    if (stop >= 0) tail = tail.slice(0, stop);

    const clipStart = (text: string) => {
      if (text.length <= before) return text;
      const cut = text.slice(-before);
      const space = cut.indexOf(" ");
      return "…" + (space >= 0 ? cut.slice(space + 1) : cut);
    };

    const clipEnd = (text: string) => {
      if (text.length <= after) return text;
      const cut = text.slice(0, after);
      const space = cut.lastIndexOf(" ");
      return (space > 0 ? cut.slice(0, space) : cut) + "…";
    };
    return {
      before: plainInline(clipStart(head)),
      passage: passageText.replaceAll("\ufffc", " "),
      after: plainInline(clipEnd(tail)),
    };
  }
  if (target.kind === "block" && target.blockId) {
    const block = doc?.blocks?.[target.blockId];
    if (!block) return null;
    const source = String(block.richText ?? "");
    const text = source.replace(/[\ufffc\n]+/g, " ").trim();
    if (!text) return null;
    return { before: "", passage: ellipsis(text, before + after), after: "" };
  }
  return null;
}

// Context around a passage is raw block text; keep it readable without
// collapsing the spacing at the passage edges.

const plainInline = (text: string) => text.replace(/[\ufffc\n]+/g, " ");

/**
 * Distinct authors after the first message, most recent first.
 */
export function replyAuthors<T extends { author?: CommentAuthor }>(
  messages: readonly T[],
  limit: number = 3,
): Array<T["author"]> {
  const seen: Map<string, T["author"]> = new Map();
  for (const message of messages.slice(1).reverse()) {
    const who = attribution(message.author);
    if (!seen.has(who.key)) seen.set(who.key, message.author);
    if (seen.size === limit) break;
  }
  return [...seen.values()];
}
