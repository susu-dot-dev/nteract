// Where a comment thread points in a live Automerge Page document. Kept
// separate from comment-thread-display.ts so shell and index routes (such as
// /inbox) stay free of @automerge/automerge/slim and model/richtext-format.ts.
import * as A from "@automerge/automerge/slim";
import { orderedBlockIds } from "../model/order.ts";
import { markerParents } from "../model/richtext-format.ts";
import type {
  CommentDisplayDoc,
  ThreadLike,
  ThreadTargetLike,
} from "./comment-thread-display.ts";

export type HeadingOutline = { level: number; offset: number; text?: string };
export type BlockOutline = { kind: string; headings: HeadingOutline[] };
export type BlockOutlineEntry = {
  index: number;
  before: HeadingOutline[];
  changes: { offset: number; path: HeadingOutline[] }[];
  kind: string;
};
export type DocOutline = { blocks: Map<string, BlockOutlineEntry>; length: number };
export type ThreadAnchorDisplay =
  | { kind: "selection"; text: string }
  | { kind: "block"; label: string }
  | { kind: "detached"; blockSurvives: boolean };
export type ThreadLocation = {
  blockId: string | undefined;
  blockSurvives: boolean;
  order: [number, number];
  headings: string[];
  anchor: ThreadAnchorDisplay;
};

const BLOCK_KINDS: Record<string, string> = {
  heading: "Section",
  paragraph: "Paragraph",
  "code-block": "Code",
  blockquote: "Quote",
  image: "Image",
  dataframe: "Dataframe",
};

function kindOf(type: string, parents: readonly string[]): string {
  const all = [...parents, type];
  if (all.some((t) => t === "table" || t.startsWith("table"))) return "Table";
  if (all.includes("task-list") || all.includes("task-item") || all.includes("task_list"))
    return "Checklist";
  if (all.some((t) => /list|list-item|list_item/.test(t))) return "List";
  return BLOCK_KINDS[parents[0] ?? type] ?? BLOCK_KINDS[type] ?? "Block";
}

// One block's first node kind and its headings with text, as
// `{ level, offset, text }` by text offset. Kept per block object: a change
// gives new objects only along the paths it touched, so the blocks it left
// aren't read again.

const blockOutlines: WeakMap<object, BlockOutline> = new WeakMap();

function blockOutline(block: object): BlockOutline {
  let cached = blockOutlines.get(block);
  if (cached) return cached;
  let kind = "Block",
    offset = 0,
    first = true;

  let heading: HeadingOutline | null = null;

  const headings: HeadingOutline[] = [];
  const automergeBlock = block as A.Doc<unknown>;
  for (const span of A.spans(automergeBlock, ["richText"])) {
    if (span.type === "block") {
      const type = String(span.value?.type ?? "");
      const parents = markerParents(span.value);
      if (first) kind = kindOf(type, parents);
      first = false;
      const attrs = span.value?.attrs as { level?: unknown } | undefined;
      heading = type === "heading" ? { level: Number(attrs?.level) || 1, offset } : null;
      offset += 1;
      continue;
    }
    if (span.type === "text") {
      if (first) kind = "Paragraph";
      first = false;
      const text = String(span.value ?? "");
      if (heading) {
        heading.text = (heading.text ?? "") + text;
        if (headings.at(-1) !== heading) headings.push(heading);
      }
      offset += text.length;
    }
  }
  cached = { kind, headings };
  try {
    blockOutlines.set(block, cached);
  } catch {
    // A block that can't be a WeakMap key is read uncached.
  }
  return cached;
}

// The Page in document order: each block's heading path by text offset and
// its first node's kind. Cached per document version; each block's part is
// cached per block object.

const outlines: WeakMap<object, DocOutline> = new WeakMap();

function outline(
  doc: NonNullable<CommentDisplayDoc> & { readonly blocks: Readonly<Record<string, object>> },
): DocOutline {
  let cached = outlines.get(doc);
  if (cached) return cached;

  const blocks: Map<string, BlockOutlineEntry> = new Map();

  const path: HeadingOutline[] = [];
  const order = orderedBlockIds(doc);
  order.forEach((blockId, index) => {
    const { kind, headings } = blockOutline(doc.blocks[blockId]);

    const entry: BlockOutlineEntry = { index, before: [...path], changes: [], kind };
    for (const heading of headings) {
      while (path.length && path[path.length - 1].level >= heading.level) path.pop();
      path.push(heading);
      entry.changes.push({ offset: heading.offset, path: [...path] });
    }
    blocks.set(blockId, entry);
  });
  cached = { blocks, length: order.length };
  outlines.set(doc, cached);
  return cached;
}

const texts = (path: readonly HeadingOutline[]): string[] =>
  path.map((heading) => heading.text?.trim()).filter((value): value is string => Boolean(value));

/**
 * Where a thread points: `order` sorts threads in document order (missing
 * blocks last), `headings` is the heading path at the anchor, and `anchor`
 * is how to show it:
 * - `{ kind: "selection", text }` for an attached passage,
 * - `{ kind: "block", label }` for a whole-block comment ("Table · Parallel
 *   preparation"),
 * - `{ kind: "detached", blockSurvives }` when the passage is gone.
 */
export function threadLocation(doc: CommentDisplayDoc, thread: ThreadLike): ThreadLocation {
  const target: ThreadTargetLike = thread?.target ?? {};
  const blockId = target.kind === "selection" ? target.anchor?.blockId : target.blockId;
  const blocks = doc?.blocks ?? {};
  const blockSurvives = Boolean(blockId && Object.hasOwn(blocks, blockId));
  const map = doc?.blocks
    ? outline(doc as { readonly blocks: Readonly<Record<string, object>> })
    : { blocks: new Map() as Map<string, BlockOutlineEntry>, length: 0 };
  const entry = blockSurvives && blockId ? map.blocks.get(blockId) : undefined;
  const context = thread?.selectionContext;
  const offset = context?.status === "attached" ? (context.start?.offsetUtf16 ?? 0) : 0;
  let path = entry?.before ?? [];
  for (const change of entry?.changes ?? []) if (change.offset <= offset) path = change.path;
  const headings = texts(path);

  let anchor: ThreadAnchorDisplay;
  if (context?.status === "attached" && context.text)
    anchor = { kind: "selection", text: context.text };
  else if (target.kind === "block" && blockSurvives && entry) {
    const within = texts(entry.changes[0]?.path ?? entry.before ?? []);
    const near = (entry.kind === "Section" ? within : headings).at(-1);
    anchor = { kind: "block", label: near ? `${entry.kind} · ${near}` : entry.kind };
  } else anchor = { kind: "detached", blockSurvives };
  return {
    blockId,
    blockSurvives,
    order: [entry ? entry.index : map.length + 1, offset],
    headings,
    anchor,
  };
}

/**
 * Compare two locations in document order.
 */
export const byDocumentOrder = (
  a: { order: readonly [number, number] },
  b: { order: readonly [number, number] },
): number => a.order[0] - b.order[0] || a.order[1] - b.order[1];
