// The writes and listings behind the New Project and Move to… dialogs.
// Each write takes a new nonce, so a retry with the same `attempt` replays
// the receipt instead of writing again.
import { listAllPages } from "./page-list.ts";
import { listProjectPages } from "./projects.ts";

export type ToolCaller = typeof import("./request.ts").tool;
export type WriteAttempt = { nonce: string };
export type AttemptError = Error & { attempt?: WriteAttempt };
export type MoveForm = { target?: string | null; parent_id?: string | null };
export type ProjectSummaryLike = {
  project_id: string;
  title?: string | null;
  legacy?: boolean;
  visibility?: string;
  role?: string;
  can_create_pages?: boolean;
};
export type MoveDestination = { target: string | null; title: string };
export type PageChoiceInput = {
  page_id: string;
  title?: string | null;
  parent_id?: string | null;
  project_id?: string | null;
  position?: string | null;
  shared?: boolean;
};
export type ParentChoice = { page_id: string; title: string; depth: number };

/**
 * A write's error, carrying the attempt a retry should replay.
 */
function attemptError(error: unknown, attempt: WriteAttempt): AttemptError {
  const failure: AttemptError = error instanceof Error ? error : new Error(String(error));
  failure.attempt = attempt;
  return failure;
}

/**
 * The attempt a write sends: the one being retried, or a new nonce.
 */
const prepare = (attempt: WriteAttempt | null | undefined): WriteAttempt =>
  attempt ?? { nonce: crypto.randomUUID() };

/**
 * create_project, the same path agents use. Returns its receipt.
 */
export async function createProject(
  call: ToolCaller,
  {
    title,
    description,
    visibility,
  }: { title: string; description?: string | null; visibility?: "private" | "organization" },
  attempt: WriteAttempt | null = null,
): Promise<unknown> {
  const keyed = prepare(attempt);
  try {
    const receipt = await call("create_project", {
      title: title.trim(),
      ...(description?.trim() ? { description: description.trim() } : {}),
      ...(visibility ? { visibility } : {}),
      ...keyed,
    });
    if (
      !receipt ||
      typeof receipt !== "object" ||
      !("project_id" in receipt) ||
      typeof receipt.project_id !== "string" ||
      !receipt.project_id
    )
      throw Error("The host did not confirm the new Project. Try again.");
    return receipt;
  } catch (error) {
    throw attemptError(error, keyed);
  }
}

/**
 * move_page's arguments for a destination: a parent Page, a Project's top
 * level, or Your items (`target` null).
 */
export function moveArguments(
  pageId: string,
  { target, parent_id }: MoveForm,
): { page_id: string; parent_id: string } | { page_id: string; project_id: string | null } {
  if (parent_id) return { page_id: pageId, parent_id };
  return { page_id: pageId, project_id: target ?? null };
}

/**
 * move_page. Returns its receipt.
 */
export async function movePage(
  call: ToolCaller,
  pageId: string,
  form: MoveForm,
  attempt: WriteAttempt | null = null,
): Promise<unknown> {
  const keyed = prepare(attempt);
  try {
    const receipt = await call("move_page", { ...moveArguments(pageId, form), ...keyed });
    if (
      !receipt ||
      typeof receipt !== "object" ||
      !("page_id" in receipt) ||
      receipt.page_id !== pageId
    )
      throw Error("The host did not confirm the Page move. Try again.");
    return receipt;
  } catch (error) {
    throw attemptError(error, keyed);
  }
}

/**
 * Destinations for the picker, respecting Boundary A between OrgCatalog and
 * legacy Projects:
 * - Org-hosted Pages (`orgHosted: true`) stay inside OrgCatalog: omit "Your
 *   items" and all legacy Projects, keeping eligible `legacy === false`
 *   Projects (plus `current` so same-Project reparenting always works).
 * - Legacy / Your items Pages (`orgHosted: false`) list "Your items" first,
 *   then legacy owned Projects (`legacy !== false`, excluding `legacy: false`
 *   OrgCatalog Projects).
 */
export function moveDestinations(
  projects: readonly ProjectSummaryLike[],
  current: ProjectSummaryLike | null = null,
  { orgHosted = false }: { orgHosted?: boolean } = {},
): MoveDestination[] {
  const eligible = projects.filter((project) => {
    if (current?.project_id && project.project_id === current.project_id) return true;
    if (orgHosted) {
      if (project.legacy !== false) return false;
      if (current?.visibility === "organization" && project.visibility === "private") return false;
      if (project.can_create_pages === false) return false;
      return (
        project.can_create_pages === true ||
        project.role === "owner" ||
        project.role === "org_admin" ||
        project.role === "editor" ||
        (project.can_create_pages === undefined && project.role === undefined)
      );
    }
    if (project.legacy === false) return false;
    return project.role === undefined || project.role === "owner";
  });
  const listed: MoveDestination[] = eligible.map((project) => ({
    target: project.project_id,
    title: project.title || "Untitled",
  }));
  if (current?.project_id && !listed.some((row) => row.target === current.project_id))
    listed.unshift({ target: current.project_id, title: current.title || "This Project" });
  return orgHosted ? listed : [{ target: null, title: "Your items" }, ...listed];
}

/**
 * Where a Page is now, for the Move dialog: the Project or Your items, and
 * the Page it sits under when it has a parent. `parents` are the parent
 * choices loaded for `origin.target`; until they load, or when the parent is
 * not among them, the parent has no title to show.
 */
export function moveOriginPlace(
  origin: { target: string | null; parent_id: string | null } | null | undefined,
  destinations: readonly MoveDestination[],
  parents: readonly { page_id: string; title: string }[] = [],
): { place: string; parent: string | null } {
  const place =
    destinations.find((destination) => destination.target === (origin?.target ?? null))?.title ??
    "This Project";
  if (!origin?.parent_id) return { place, parent: null };
  const parent = parents.find((row) => row.page_id === origin.parent_id);
  return { place, parent: parent ? parent.title || "Untitled" : "another Page" };
}

/**
 * Pages a moved Page could go under at a destination: owned, not the moved Page or one of
 * its sub-pages. Rows are `{ page_id, title, depth }` in tree order.
 */
export function parentChoices(pages: readonly PageChoiceInput[], movingId: string): ParentChoice[] {
  const owned = pages.filter((page) => !page.shared);
  const ids = new Set(owned.map((page) => page.page_id));

  const children: Map<string | null, PageChoiceInput[]> = new Map();
  for (const page of owned) {
    const parent = page.parent_id && ids.has(page.parent_id) ? page.parent_id : null;
    let bucket = children.get(parent);
    if (!bucket) {
      bucket = [];
      children.set(parent, bucket);
    }
    bucket.push(page);
  }

  const order = (a: PageChoiceInput, b: PageChoiceInput) =>
    (a.position ?? "") === (b.position ?? "")
      ? (a.title || "").localeCompare(b.title || "")
      : (a.position ?? "") < (b.position ?? "")
        ? -1
        : 1;

  const rows: ParentChoice[] = [];

  const visit = (parent: string | null, depth: number) => {
    for (const page of (children.get(parent) ?? []).sort(order)) {
      // The moved Page and its subtree can't hold it.
      if (page.page_id === movingId) continue;
      rows.push({ page_id: page.page_id, title: page.title || "Untitled", depth });
      if (depth < 8) visit(page.page_id, depth + 1);
    }
  };
  visit(null, 0);
  return rows;
}

/**
 * The Pages at a destination, as parent choices.
 */
export async function loadParentChoices(
  call: ToolCaller,
  target: string | null,
  movingId: string,
): Promise<ParentChoice[]> {
  const pages: PageChoiceInput[] =
    target === null
      ? ((await listAllPages(call)).pages ?? []).filter((page: PageChoiceInput) => !page.project_id)
      : await listProjectPages(call, target);
  return parentChoices(pages, movingId);
}
