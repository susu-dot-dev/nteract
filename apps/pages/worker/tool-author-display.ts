import { normalizeReadAgentId, type AgentId } from "../model/agent-id.ts";
import { isMap } from "../model/view-record.ts";
import { logFailure } from "./auth.ts";
import { resolveProfileDisplays, type ProfilesEnv } from "./profile-display.ts";

/** Only call after the Page host has admitted the read. */
export async function attachToolAuthorProfiles(
  body: Record<string, unknown>,
  operation: string,
  env: ProfilesEnv | null | undefined,
): Promise<Record<string, unknown>> {
  const authors: Record<string, unknown>[] = [];
  const author = (value: unknown) => {
    if (!isMap(value)) return value;
    // Unrecorded change writers are not authors and have no display field.
    if (!Object.hasOwn(value, "principal") && !Object.hasOwn(value, "displayName")) return value;
    const copy = { ...value };
    if (isMap(copy.actor)) {
      const id = normalizeReadAgentId(copy.actor.id);
      if (id) copy.actor = { ...copy.actor, id };
    }
    authors.push(copy);
    return copy;
  };
  const comments = (value: unknown) =>
    Array.isArray(value)
      ? value.map((thread) =>
          isMap(thread) && Array.isArray(thread.messages)
            ? {
                ...thread,
                messages: thread.messages.map((message: unknown) =>
                  isMap(message) && isMap(message.author)
                    ? { ...message, author: author(message.author) }
                    : message,
                ),
              }
            : thread,
        )
      : value;
  const producer = (value: unknown) =>
    isMap(value) && isMap(value.by) ? { ...value, by: author(value.by) } : value;
  // Presence comes from the Page host; inspect only its identity entries,
  // not arbitrary document or progress payloads.
  const roster = (value: unknown) => {
    if (!isMap(value)) return value;
    const copy = { ...value };
    for (const key of ["participants", "progress", "agents", "thread_activity"]) {
      if (Array.isArray(copy[key])) copy[key] = copy[key].map(author);
    }
    return copy;
  };

  const result = { ...body };
  if (Object.hasOwn(result, "comments")) result.comments = comments(result.comments);
  if (Object.hasOwn(result, "presence")) result.presence = roster(result.presence);
  if (operation === "read_page_presence") {
    const presence = roster(result);
    if (isMap(presence)) Object.assign(result, presence);
  }
  if (operation === "read_page") {
    if (isMap(result.source)) {
      const source = { ...result.source };
      if (Object.hasOwn(source, "producer")) source.producer = producer(source.producer);
      if (Array.isArray(source.history))
        source.history = source.history.map((entry: unknown) =>
          isMap(entry) && isMap(entry.by) ? { ...entry, by: author(entry.by) } : entry,
        );
      result.source = source;
    }
    if (isMap(result.view)) {
      const view = { ...result.view };
      if (Object.hasOwn(view, "producer")) view.producer = producer(view.producer);
      result.view = view;
    }
  } else if (operation === "read_page_changes" && Array.isArray(result.writers)) {
    result.writers = result.writers.map(author);
  }

  if (!authors.length) return result;
  const principals: string[] = [];
  const actors: Array<{ principal: string; actorId: AgentId }> = [];
  for (const entry of authors) {
    if (typeof entry.principal !== "string" || !entry.principal) continue;
    principals.push(entry.principal);
    const actorId = isMap(entry.actor) ? normalizeReadAgentId(entry.actor.id) : null;
    if (actorId) actors.push({ principal: entry.principal, actorId });
  }
  const profiles = await resolveProfileDisplays(env, { principals, actors }).catch((error) => {
    logFailure(error, "tool");
    return { users: {}, agents: {} };
  });
  return { ...result, profiles };
}
