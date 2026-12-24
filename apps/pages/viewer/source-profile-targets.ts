import type { SubjectAuthor } from "./comment-author-pictures.ts";

/** Only writers rendered in the selected source's details need a lookup. */
export function sourceProfileAuthors(
  producer: { by?: SubjectAuthor | null } | null | undefined,
  history: readonly { by?: SubjectAuthor | null }[],
  showHistory: boolean,
): Array<SubjectAuthor | null | undefined> {
  return [producer?.by, ...(showHistory ? history.map((entry) => entry.by) : [])];
}
