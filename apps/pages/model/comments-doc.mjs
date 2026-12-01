// @ts-check
import * as A from "@automerge/automerge/slim";

/**
 * @typedef {{
 *   blockId: string;
 *   textObjectId: string;
 *   relativePositionBase64: string;
 * }} CommentEndpoint
 * @typedef {(
 *   | { kind: "block"; blockId: string; quote?: undefined }
 *   | { kind: "selection"; anchor: CommentEndpoint; head: CommentEndpoint; quote?: string }
 * )} CommentAnchor
 * @typedef {{
 *   principal: string;
 *   displayName: string;
 *   driver: string;
 *   actor?: import("../types/pages.d.ts").PagesActor;
 * }} CommentAuthor
 * @typedef {{
 *   richText: string;
 *   bodyFormat?: "plain";
 *   author: CommentAuthor;
 *   createdAt: string;
 *   deletedAt: string | null;
 * }} CommentMessage
 * @typedef {{
 *   target: CommentAnchor;
 *   author: CommentAuthor;
 *   createdAt: string;
 *   status: { value: "open" | "resolved"; at: string };
 *   messages: Record<string, CommentMessage>;
 * }} CommentThread
 * @typedef {{
 *   threads: Record<string, CommentThread>;
 *   schema?: { features?: string[] };
 * }} CommentsDoc
 */

/** A Page's comments live in their own Automerge document, owned by the Page
 * Durable Object and synced beside the Page document on the same socket. Its
 * shape:
 *
 * ```
 * {
 *   threads: {
 *     [threadId]: {
 *       target: CommentAnchor,     // Automerge cursors into the Page document
 *       author: { principal, displayName, driver },
 *       createdAt: ISO string,
 *       status: { value: "open" | "resolved", at: ISO string },
 *       messages: {
 *         [messageId]: {
 *           richText: rich text,   // the editor's spans, as a Page body holds
 *           bodyFormat?: "plain",  // written as literal text; reads return it
 *           author: { principal, displayName, driver, actor? },
 *           createdAt: ISO string,
 *           deletedAt: null | ISO string,   // soft delete
 *         },
 *       },
 *     },
 *   },
 *   schema?: { features: [...] },  // the stamp rich comment content needs
 * }
 * ```
 *
 * This is `pages.comments` format 2 (model/document-types.mjs). A message's
 * `richText` is in the form a Page block's is: every node opens with its
 * marker, and only a merge leaves unmarked text (model/wordgard-doc.mjs).
 * Admission refuses any other message field and spans out of the editor's
 * form (`outdated_form`, comment-authority.mjs).
 *
 * A thread is the shape a thread had inside the Page document, unchanged, so
 * the migration copies it whole and every reader projects it the same way.
 * `CommentAnchor` is `{ kind: "block", blockId }` or `{ kind: "selection",
 * anchor: Endpoint, head: Endpoint, quote?: string }` with `Endpoint = { blockId,
 * textObjectId, relativePositionBase64 }`. Anchors resolve against the Page
 * document; the comments document never names a host or an origin.
 *
 * `author.principal` is the authenticated person. `displayName` and `driver`
 * are labels that never authorize anything. `author.actor` is `{ id }`, the
 * agent the identity provider says acted for `author.principal`. Only the
 * host sets it, from the verified credential and under the `comment-agent`
 * stamp, so "agent `id` on behalf of the person" is what the message records;
 * a synced change that carries one is refused (comment-authority.mjs). Earlier
 * builds stored `author.agent`, what a client said about itself. It is read as
 * nothing and never written.
 * comment-authority.mjs holds the per-author rules every incoming change from
 * a peer must pass.
 *
 * Room for later: a per-thread `reactions` map keyed by random IDs, each
 * `{ emoji, principal, target }`, owned by its principal. Nothing writes it in
 * this version, and the authority check refuses it until a build adds it.
 */
export const THREAD_FIELDS = Object.freeze(["target", "author", "createdAt", "status", "messages"]);
export const MESSAGE_FIELDS = Object.freeze([
  "richText",
  "bodyFormat",
  "author",
  "createdAt",
  "deletedAt",
]);
/** Fields an author may change on their own message after creating it. */
export const MESSAGE_EDITABLE = Object.freeze(["richText", "bodyFormat", "deletedAt"]);
export const THREAD_STATUSES = Object.freeze(["open", "resolved"]);
/** The schema feature a Page carries once its comments moved out. A build
 * without it would write comments into the Page document, so it opens the
 * Page read-only and the host refuses its writes. */
export const COMMENTS_FEATURE = "comments-doc";
export const COMMENT_QUOTE_FEATURE = "comment-quote";
export const COMMENT_QUOTE_LENGTH = 320;
/** The schema feature the comments document carries once a message author
 * holds `actor`. */
export const COMMENT_AGENT_FEATURE = "comment-agent";

/** Hex of 16 bytes: the genesis actor for a comments document.
 * @param {string} uuid
 * @returns {string}
 */
function genesisActor(uuid) {
  const hex = String(uuid).replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw Error("Invalid comments document id");
  return hex;
}

/** The comments document's first change. It is a pure function of the
 * document's id, so writing it twice stores the same change: a host that
 * crashed between creating the document and recording it in the Page record
 * creates the identical genesis again. Nothing else ever writes with this
 * actor.
 * @param {string} uuid
 * @returns {A.Doc<CommentsDoc>}
 */
export function commentsGenesis(uuid) {
  return A.change(
    /** @type {A.Doc<CommentsDoc>} */ (A.init({ actor: genesisActor(uuid) })),
    { time: 0, message: "comments document" },
    (doc) => {
      doc.threads = {};
    },
  );
}

/** The thread map of a comments document, or an empty object.
 * @param {unknown} commentsDoc
 * @returns {Record<string, CommentThread>}
 */
export function commentThreads(commentsDoc) {
  const threads =
    commentsDoc && typeof commentsDoc === "object"
      ? /** @type {{ threads?: unknown }} */ (commentsDoc).threads
      : undefined;
  return threads && typeof threads === "object" && !Array.isArray(threads)
    ? /** @type {Record<string, CommentThread>} */ (threads)
    : {};
}
