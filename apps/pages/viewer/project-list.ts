/**
 * The signed-in account's Projects (list_projects' first page), shared by the
 * shell: the library's Project filter and Project labels, the Browse picker,
 * Move to… and the first page of /projects all read one request. A request
 * made while another for the same account is in flight joins it.
 *
 * States:
 * - idle: nothing known and nothing asked. The shell asks when the library
 *   shows (main.tsx).
 * - loading: the first request for `principal` is in flight under `key`.
 * - ready: `principal`'s Projects are in the store. `verified` says the
 *   answer named `principal`; an answer that named no account isn't.
 * - refreshing: a later request for `principal` is in flight under `key`;
 *   the Projects already listed stay, with their `verified`.
 * - failed: `principal`'s request failed with no answer to keep. The next
 *   request loads again.
 *
 * Events:
 * - request: list `principal`'s Projects. One in flight for the same account
 *   answers it (rejected as joined) unless `fresh` asks for a new one, as
 *   after a create or move this tab made. Another account starts over.
 * - loaded / failed: the request for `key` settled; `loaded` says whether
 *   the answer was `verified`. A key that no longer matches belongs to a
 *   superseded request. A failed first request leaves `failed`; so does a
 *   failed refresh, unless what was listed was verified, which stays.
 * - abandoned: nothing more will ask for `principal`'s Projects by itself: a
 *   signed-out recovery ended after a refusal forgot them. Only `idle` moves.
 * - reset: another account signed in, or none did.
 *
 * Effects: `fetch` asks list_projects under `key`; `show` puts that answer's
 * Projects in the store for the state's account; `clear` empties the store.
 *
 * list_projects names the `principal` that answered. An answer for any other
 * account than the request's (another window signed in) settles as `failed`,
 * so it never shows as this account's Projects, and `onOtherAccount` asks the
 * shell to recheck who is signed in, as the library and the Browse picker do
 * for a list_pages answer. An answer that names no
 * account (an older API, during a deploy) shows, as the library listing shows
 * such a page, but it is never authoritative past its own request: the next
 * request replaces it, and if that request fails the unverified Projects go
 * rather than stay. The listing cache (listing-cache.ts) applies the same
 * rule by never storing a page that names no account.
 */
import { defineMachine, reject } from "../shared/machine.ts";
import { Store } from "./store.ts";
import { PROJECTS_PER_REQUEST } from "./listing.ts";

export type ProjectListState =
  | { name: "idle" }
  | { name: "loading"; principal: string; key: string }
  | { name: "ready"; principal: string; verified: boolean }
  | { name: "refreshing"; principal: string; key: string; verified: boolean }
  | { name: "failed"; principal: string };
export type ProjectListEvent =
  | { type: "request"; principal: string; key: string; fresh: boolean }
  | { type: "loaded"; key: string; verified: boolean }
  | { type: "failed"; key: string }
  | { type: "abandoned"; principal: string }
  | { type: "reset" };
export type ProjectListEffect =
  | { type: "fetch"; key: string }
  | { type: "show"; key: string }
  | { type: "clear" };
export type ProjectListItem = import("./Library.tsx").LibraryProject & {
  role?: string;
  legacy?: boolean;
  can_create_pages?: boolean;
  can_manage_access?: boolean;
  can_delete?: boolean;
};
export type ProjectListAnswer = {
  principal?: string;
  projects?: readonly ProjectListItem[];
  org_projects?: readonly ProjectListItem[];
  legacy_projects?: readonly ProjectListItem[];
  [key: string]: unknown;
};
/** What a screen can say about the Projects of the snapshot's `principal`:
 * the machine's state, where `ready` holds during a refresh too. */
export type ProjectListStatus = "idle" | "loading" | "ready" | "failed";
export type ProjectListSnapshot = Readonly<{
  principal: string | null;
  projects: readonly ProjectListItem[];
  orgProjects: readonly ProjectListItem[];
  legacyProjects: readonly ProjectListItem[];
  status: ProjectListStatus;
}>;
const STATUS: Readonly<Record<ProjectListState["name"], ProjectListStatus>> = Object.freeze({
  idle: "idle",
  loading: "loading",
  ready: "ready",
  refreshing: "ready",
  failed: "failed",
});

const check = (condition: boolean, message: string) => {
  if (!condition) throw new Error(message);
};

const text = (value: unknown) => typeof value === "string" && value !== "";

const shape = (head: string, keys: readonly string[]) => (value: Record<string, unknown>) => {
  for (const key of Object.keys(value))
    check(key === head || keys.includes(key), `unexpected field ${key}`);
  if (keys.includes("verified"))
    check(typeof value.verified === "boolean", "verified is a boolean");
  if (keys.includes("principal")) check(text(value.principal), "principal is required");
  if (keys.includes("key")) check(text(value.key), "key is required");
  if (keys.includes("fresh")) check(typeof value.fresh === "boolean", "fresh is a boolean");
};

const state = (...keys: string[]) => shape("name", keys);

const event = (...keys: string[]) => shape("type", keys);

export const projectListSpec = Object.freeze({
  name: "project-list",
  states: ["idle", "loading", "ready", "refreshing", "failed"],
  events: ["request", "loaded", "failed", "abandoned", "reset"],
  cases: {
    "loading/request": ["join", "fresh", "account"],
    "refreshing/request": ["join", "fresh", "account"],
    "ready/request": ["same", "account"],
    "failed/request": ["same", "account"],
    "loading/loaded": ["current", "stale"],
    "loading/failed": ["current", "stale"],
    "refreshing/loaded": ["current", "stale"],
    "refreshing/failed": ["kept", "dropped", "stale"],
  },
  validate: {
    states: {
      idle: state(),
      loading: state("principal", "key"),
      ready: state("principal", "verified"),
      refreshing: state("principal", "key", "verified"),
      failed: state("principal"),
    },
    events: {
      request: event("principal", "key", "fresh"),
      loaded: event("key", "verified"),
      failed: event("key"),
      abandoned: event("principal"),
      reset: event(),
    },
    effects: { fetch: event("key"), show: event("key"), clear: event() },
  },
});

export const REJECT = Object.freeze({
  joined: "A request for this account is already in flight",
  idle: "No request is in flight",
  stale: "A newer request superseded this one",
  settled: "The account's Projects were asked for",
});

const inFlight = (
  current: ProjectListState,
): current is Extract<ProjectListState, { name: "loading" | "refreshing" }> =>
  current.name === "loading" || current.name === "refreshing";

function transition(
  current: ProjectListState,
  input: ProjectListEvent,
): import("../shared/machine.ts").TransitionResult<ProjectListState, ProjectListEffect> {
  if (input.type === "reset") return { state: { name: "idle" }, effects: [{ type: "clear" }] };
  if (input.type === "request") {
    if (current.name !== "idle" && current.principal === input.principal) {
      if (inFlight(current) && !input.fresh) return reject(current, REJECT.joined);

      const next: ProjectListState =
        current.name === "loading" || current.name === "failed"
          ? { name: "loading", principal: input.principal, key: input.key }
          : {
              name: "refreshing",
              principal: input.principal,
              key: input.key,
              verified: current.verified,
            };
      return { state: next, effects: [{ type: "fetch", key: input.key }] };
    }

    const effects: ProjectListEffect[] =
      current.name === "idle"
        ? [{ type: "fetch", key: input.key }]
        : [{ type: "clear" }, { type: "fetch", key: input.key }];
    return {
      state: { name: "loading", principal: input.principal, key: input.key },
      effects,
    };
  }
  if (input.type === "abandoned")
    return current.name === "idle"
      ? { state: { name: "failed", principal: input.principal }, effects: [] }
      : reject(current, REJECT.settled);
  if (!inFlight(current)) return reject(current, REJECT.idle);
  if (input.key !== current.key) return reject(current, REJECT.stale);
  if (input.type === "loaded")
    return {
      state: { name: "ready", principal: current.principal, verified: input.verified },
      effects: [{ type: "show", key: input.key }],
    };
  if (current.name === "refreshing" && current.verified)
    return { state: { name: "ready", principal: current.principal, verified: true }, effects: [] };
  return {
    state: { name: "failed", principal: current.principal },
    effects: current.name === "refreshing" ? [{ type: "clear" }] : [],
  };
}

export const projectListMachine = defineMachine({
  ...projectListSpec,
  initial: { name: "idle" } as ProjectListState,
  transition,
});

const EMPTY: ProjectListSnapshot = Object.freeze({
  principal: null,
  projects: Object.freeze([]),
  orgProjects: Object.freeze([]),
  legacyProjects: Object.freeze([]),
  status: "idle",
});

/**
 * Partition the two `list_projects` responses (`legacy: false` and
 * `legacy: true`) into OrgCatalog Projects and legacy Projects without
 * duplicate `project_id` entries. Explicit `legacy` flags always win; an
 * untagged item returned identically by both calls (for example, by a test
 * double that ignores `args.legacy`) is kept once in `orgProjects` with its
 * `legacy` flag left unset so callers can tell it was not tagged by the host.
 */
export function partitionProjects(
  orgRaw: readonly ProjectListItem[] = [],
  legacyRaw: readonly ProjectListItem[] = [],
): {
  projects: ProjectListItem[];
  orgProjects: ProjectListItem[];
  legacyProjects: ProjectListItem[];
} {
  const untaggedLegacyIds = new Set(
    legacyRaw
      .filter((item) => item && typeof item.project_id === "string" && item.legacy === undefined)
      .map((item) => item.project_id),
  );
  const orgProjects: ProjectListItem[] = [];
  const legacyProjects: ProjectListItem[] = [];
  const orgIds = new Set<string>();
  const legacyIds = new Set<string>();
  const explicitLegacyFromOrg: ProjectListItem[] = [];

  for (const item of orgRaw) {
    if (!item || typeof item.project_id !== "string") continue;
    if (item.legacy === true) {
      explicitLegacyFromOrg.push(item);
      continue;
    }
    if (orgIds.has(item.project_id)) continue;
    orgIds.add(item.project_id);
    if (item.legacy === false) orgProjects.push(item);
    else if (untaggedLegacyIds.has(item.project_id)) orgProjects.push(item);
    else orgProjects.push({ ...item, legacy: false });
  }

  for (const item of legacyRaw) {
    if (!item || typeof item.project_id !== "string") continue;
    if (item.legacy === false) {
      if (!orgIds.has(item.project_id)) {
        orgIds.add(item.project_id);
        orgProjects.push(item);
      }
      continue;
    }
    if (item.legacy === undefined && orgIds.has(item.project_id)) continue;
    if (legacyIds.has(item.project_id)) continue;
    legacyIds.add(item.project_id);
    legacyProjects.push(item.legacy === true ? item : { ...item, legacy: true });
  }

  for (const item of explicitLegacyFromOrg) {
    if (legacyIds.has(item.project_id)) continue;
    legacyIds.add(item.project_id);
    legacyProjects.push(item);
  }

  return {
    projects: [...orgProjects, ...legacyProjects],
    orgProjects,
    legacyProjects,
  };
}

/** Runs the machine against `call` (request.ts `tool`). The store holds
 * `{ principal, projects, orgProjects, legacyProjects, status }`; `status`
 * follows the machine's state, and `principal` is the account a `ready` or
 * `failed` one is about. `onOtherAccount()` hears when either parallel
 * request answers for another account; a superseded one's answer says
 * nothing. */
export class ProjectList {
  store: Store<ProjectListSnapshot> = new Store(EMPTY);

  #state: ProjectListState = projectListMachine.initial;

  #call: (
    operation: "list_projects",
    args?: Record<string, unknown>,
  ) => Promise<ProjectListAnswer> | ProjectListAnswer;

  #newKey: () => string;

  #onOtherAccount: () => void;
  // The request pair the machine's state names: { key, promise, orgPromise, legacyPromise }.

  #flight: {
    key: string;
    promise: Promise<ProjectListAnswer>;
    orgPromise: Promise<ProjectListAnswer>;
    legacyPromise: Promise<ProjectListAnswer>;
  } | null = null;

  #answer: {
    orgProjects: ProjectListItem[];
    legacyProjects: ProjectListItem[];
    projects: ProjectListItem[];
  } | null = null;

  constructor({
    call,
    newKey = () => crypto.randomUUID(),
    onOtherAccount = () => {},
  }: {
    call: (
      operation: "list_projects",
      args?: Record<string, unknown>,
    ) => Promise<ProjectListAnswer> | ProjectListAnswer;
    newKey?: () => string;
    onOtherAccount?: () => void;
  }) {
    this.#call = call;
    this.#newKey = newKey;
    this.#onOtherAccount = onOtherAccount;
  }

  get state(): ProjectListState {
    return this.#state;
  }
  /** True only for a Project explicitly known to belong to OrgCatalog (`legacy === false`). */
  isOrgProject(projectId: string | null | undefined): boolean {
    if (!projectId) return false;
    return this.store
      .snapshot()
      .orgProjects.some((project) => project.project_id === projectId && project.legacy === false);
  }
  /** True only for a Project in the legacy list. */
  isLegacyProject(projectId: string | null | undefined): boolean {
    if (!projectId) return false;
    return this.store.snapshot().legacyProjects.some((project) => project.project_id === projectId);
  }
  /**
   * `principal`'s merged list_projects answer: the request in flight for that
   *  account, or a new one. `fresh` asks again even when one is in flight.
   */
  request(
    principal: string | null | undefined,
    { fresh = false }: { fresh?: boolean } = {},
  ): Promise<ProjectListAnswer> {
    if (!principal) return Promise.reject(new Error("Sign in to list Projects"));
    this.#dispatch({ type: "request", principal, key: this.#newKey(), fresh });
    if (!this.#flight) return Promise.reject(new Error("No request is in flight"));
    return this.#flight.promise;
  }
  /**
   * One half of `principal`'s shared first-page `list_projects` pair (`legacy: false`
   * for OrgCatalog Projects, `legacy: true` for legacy Projects). Calling both halves
   * on the same turn shares a single dual fetch.
   */
  requestPart(
    principal: string | null | undefined,
    legacy: boolean,
    { fresh = false }: { fresh?: boolean } = {},
  ): Promise<ProjectListAnswer> {
    if (!principal) return Promise.reject(new Error("Sign in to list Projects"));
    this.#dispatch({ type: "request", principal, key: this.#newKey(), fresh });
    if (!this.#flight) return Promise.reject(new Error("No request is in flight"));
    return legacy ? this.#flight.legacyPromise : this.#flight.orgPromise;
  }
  /** Patch a remembered Project's title in place so returning to the dashboard
   * shows a rename typed in this tab before the refreshed list arrives.
   * Returns true when a remembered Project's title actually changed. */
  retitle(projectId: string, title: unknown): boolean {
    if (!projectId || typeof title !== "string") return false;
    let changed = false;
    const patch = (list: readonly ProjectListItem[]) =>
      list.map((project) => {
        if (project.project_id !== projectId || project.title === title) return project;
        changed = true;
        return { ...project, title };
      });
    this.store.update((snapshot) => {
      if (snapshot.status !== "ready") return snapshot;
      const orgProjects = patch(snapshot.orgProjects);
      const legacyProjects = patch(snapshot.legacyProjects);
      const projects = patch(snapshot.projects);
      return changed ? { ...snapshot, projects, orgProjects, legacyProjects } : snapshot;
    });
    return changed;
  }
  /** Say that nothing more will ask for `principal`'s Projects by itself, so
   * a list with nothing asked reads as failed. Any other state stays. */
  abandon(principal: string) {
    this.#dispatch({ type: "abandoned", principal });
  }
  /** Forget the account's Projects: another account signed in, or none. */
  reset() {
    this.#dispatch({ type: "reset" });
  }

  #dispatch(input: ProjectListEvent) {
    const result = projectListMachine.step(this.#state, input);
    if (result.rejected) return false;
    this.#state = result.state;
    for (const effect of result.effects) this.#run(effect);
    const next = this.#state;
    const status = STATUS[next.name];
    this.store.update((current) => {
      if (current.status === status) return current;
      return next.name === "failed"
        ? { ...EMPTY, principal: next.principal, status }
        : { ...current, status };
    });
    return true;
  }

  #callSafe(args: Record<string, unknown>): Promise<ProjectListAnswer> {
    try {
      return Promise.resolve(this.#call("list_projects", args));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  #run(effect: ProjectListEffect) {
    switch (effect.type) {
      case "clear":
        this.#flight = null;
        this.store.update(() => EMPTY);
        return;
      case "show": {
        const answered = this.#answer ?? { projects: [], orgProjects: [], legacyProjects: [] };
        this.#answer = null;
        const principal = this.#state.name === "idle" ? null : this.#state.principal;
        this.store.update(() => ({
          principal,
          projects: answered.projects,
          orgProjects: answered.orgProjects,
          legacyProjects: answered.legacyProjects,
          status: "ready",
        }));
        return;
      }
      case "fetch": {
        const { key } = effect;
        const orgPromise = this.#callSafe({ limit: PROJECTS_PER_REQUEST, legacy: false });
        const legacyPromise = this.#callSafe({ limit: PROJECTS_PER_REQUEST, legacy: true });
        const promise = Promise.all([orgPromise, legacyPromise]).then(
          ([orgAnswer, legacyAnswer]) => {
            const orgRaw = Array.isArray(orgAnswer?.projects) ? orgAnswer.projects : [];
            const legacyRaw = Array.isArray(legacyAnswer?.projects) ? legacyAnswer.projects : [];
            const partitioned = partitionProjects(orgRaw, legacyRaw);
            const principal =
              typeof orgAnswer?.principal === "string"
                ? orgAnswer.principal
                : typeof legacyAnswer?.principal === "string"
                  ? legacyAnswer.principal
                  : undefined;
            return {
              ...orgAnswer,
              projects: partitioned.projects,
              org_projects: partitioned.orgProjects,
              legacy_projects: partitioned.legacyProjects,
              ...(principal !== undefined ? { principal } : {}),
            };
          },
        );
        this.#flight = { key, promise, orgPromise, legacyPromise };
        // Attach handlers to both halves as well so a rejection in one while the
        // other is still pending never becomes an unhandled rejection.
        const handleOtherAccount = () => {
          if (this.#dispatch({ type: "failed", key })) this.#onOtherAccount();
        };
        const currentPrincipal = () => (this.#state.name === "idle" ? null : this.#state.principal);
        Promise.all([orgPromise, legacyPromise]).then(
          ([orgAnswer, legacyAnswer]) => {
            const expected = currentPrincipal();
            if (
              (orgAnswer?.principal && orgAnswer.principal !== expected) ||
              (legacyAnswer?.principal && legacyAnswer.principal !== expected)
            ) {
              handleOtherAccount();
              return;
            }
            const orgRaw = Array.isArray(orgAnswer?.projects) ? orgAnswer.projects : [];
            const legacyRaw = Array.isArray(legacyAnswer?.projects) ? legacyAnswer.projects : [];
            this.#answer = partitionProjects(orgRaw, legacyRaw);
            const verified =
              orgAnswer?.principal === expected && legacyAnswer?.principal === expected;
            if (!this.#dispatch({ type: "loaded", key, verified })) this.#answer = null;
          },
          () => this.#dispatch({ type: "failed", key }),
        );
        // If either half resolves early for another account while the other is
        // still pending, fail right away and recheck the session once.
        orgPromise.then(
          (answer) => {
            const expected = currentPrincipal();
            if (answer?.principal && answer.principal !== expected) handleOtherAccount();
          },
          () => {},
        );
        legacyPromise.then(
          (answer) => {
            const expected = currentPrincipal();
            if (answer?.principal && answer.principal !== expected) handleOtherAccount();
          },
          () => {},
        );
        return;
      }
    }
    const unknownEffect = effect as { type?: unknown };
    throw new Error(`unknown effect ${unknownEffect.type}`);
  }
}
