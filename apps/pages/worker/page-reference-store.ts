import { normalizeReadAgentId, type AgentId } from "../model/agent-id.ts";
import { clearPrefixes, type PagesDurableObjectStorage } from "./plain-sync.ts";
import { actorPairKey } from "./profile-display.ts";
import { STORAGE_KEYS_PER_CALL } from "./storage-guard.ts";

// Normative Page-host-local references, not a synced Page family document.
// Stored directly as plain KV keys (`page-ref/p/<principal>` and
// `page-ref/a/["<principal>","<agentId>"]`) inside the Page DO with an in-memory
// cache — zero Automerge WASM and zero compaction overhead.
const PREFIX = "page-ref/";
const PERSON_PREFIX = `${PREFIX}p/`;
const AGENT_PREFIX = `${PREFIX}a/`;
const LIST_LIMIT = 256;

export type PageReferencePair = { principal: string; agentId: string };
export type PageReferences = {
  people?: readonly string[];
  agents?: readonly PageReferencePair[];
};
export type PageReferenceIntersection = {
  people: string[];
  agents: { principal: string; agentId: AgentId }[];
};

type Lifecycle = "open" | "closing" | "closed" | "purging" | "purge-failed" | "purged";

const personStorageKey = (principal: string) => `${PERSON_PREFIX}${principal}`;
const agentStorageKey = (principal: string, agentId: AgentId) =>
  `${AGENT_PREFIX}${actorPairKey(principal, agentId)}`;

function normalize(input: PageReferences, includeAgentPeople = false): PageReferenceIntersection {
  const people = new Set<string>();
  const agents = new Map<string, { principal: string; agentId: AgentId }>();
  for (const principal of input.people ?? []) {
    if (typeof principal !== "string" || !principal)
      throw new TypeError("Invalid person reference");
    people.add(principal);
  }
  for (const pair of input.agents ?? []) {
    if (typeof pair.principal !== "string" || !pair.principal)
      throw new TypeError("Invalid person reference");
    const agentId = normalizeReadAgentId(pair.agentId);
    if (!agentId) throw new TypeError("Invalid agent reference");
    if (includeAgentPeople) people.add(pair.principal);
    agents.set(actorPairKey(pair.principal, agentId), { principal: pair.principal, agentId });
  }
  return { people: [...people], agents: [...agents.values()] };
}

/** One instance per Page host. Pass the host's guarded storage, never raw storage. */
export class PageReferenceStore {
  #storage: PagesDurableObjectStorage;
  #people: Set<string> = new Set();
  #agents: Set<string> = new Set();
  #loaded = false;
  #tail: Promise<void> = Promise.resolve();
  #state: Lifecycle = "open";
  #purge: Promise<void> | null = null;

  constructor(storage: PagesDurableObjectStorage) {
    this.#storage = storage;
  }

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(work);
    this.#tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  #requireOpen() {
    if (this.#state !== "open") throw new Error("Page reference store is not open");
  }

  async #barrier() {
    if (typeof this.#storage.sync !== "function")
      throw new TypeError("Storage does not support sync()");
    await this.#storage.sync();
  }

  #forget() {
    this.#people.clear();
    this.#agents.clear();
    this.#loaded = false;
  }

  async #load(): Promise<void> {
    if (this.#loaded) return;
    const people = new Set<string>();
    const agents = new Set<string>();
    let startAfter: string | undefined;
    for (;;) {
      const page = await this.#storage.list({
        prefix: PREFIX,
        limit: LIST_LIMIT,
        ...(startAfter !== undefined && { startAfter }),
      });
      let lastKey: string | undefined;
      for (const key of page.keys()) {
        lastKey = key;
        if (key.startsWith(PERSON_PREFIX)) {
          people.add(key.slice(PERSON_PREFIX.length));
        } else if (key.startsWith(AGENT_PREFIX)) {
          agents.add(key.slice(AGENT_PREFIX.length));
        }
      }
      if (page.size < LIST_LIMIT || lastKey === undefined) break;
      startAfter = lastKey;
    }
    // Cross a durability barrier on cold load so we never trust uncommitted writes.
    await this.#barrier();
    this.#people = people;
    this.#agents = agents;
    this.#loaded = true;
  }

  /**
   * Confirm references before writing a source. A pair also records its person.
   * A cached no-op does not check host retirement: the caller must independently
   * persist the source through the host's guarded storage.
   */
  ensure(input: PageReferences): Promise<void> {
    this.#requireOpen();
    const refs = normalize(input, true);
    if (!refs.people.length && !refs.agents.length) return Promise.resolve();
    return this.#enqueue(async () => {
      try {
        await this.#load();
        const missingPeople = refs.people.filter((principal) => !this.#people.has(principal));
        const missingAgents = refs.agents.filter(
          ({ principal, agentId }) => !this.#agents.has(actorPairKey(principal, agentId)),
        );
        if (!missingPeople.length && !missingAgents.length) return;

        const entries: Array<[string, number]> = [
          ...missingPeople.map((principal): [string, number] => [personStorageKey(principal), 1]),
          ...missingAgents.map(({ principal, agentId }): [string, number] => [
            agentStorageKey(principal, agentId),
            1,
          ]),
        ];
        for (let i = 0; i < entries.length; i += STORAGE_KEYS_PER_CALL) {
          const batch = Object.fromEntries(entries.slice(i, i + STORAGE_KEYS_PER_CALL));
          await this.#storage.put(batch);
        }
        await this.#barrier();
        for (const principal of missingPeople) this.#people.add(principal);
        for (const { principal, agentId } of missingAgents) {
          this.#agents.add(actorPairKey(principal, agentId));
        }
      } catch (error) {
        this.#forget();
        throw error;
      }
    });
  }

  /** Intersect candidates with confirmed references; this is not an access check. */
  intersect(input: PageReferences): Promise<PageReferenceIntersection> {
    this.#requireOpen();
    const refs = normalize(input);
    if (!refs.people.length && !refs.agents.length)
      return Promise.resolve({ people: [], agents: [] });
    return this.#enqueue(async () => {
      try {
        await this.#load();
        return {
          people: refs.people.filter((principal) => this.#people.has(principal)),
          agents: refs.agents.filter(({ principal, agentId }) =>
            this.#agents.has(actorPairKey(principal, agentId)),
          ),
        };
      } catch (error) {
        this.#forget();
        throw error;
      }
    });
  }

  /** Wait for previously queued operations to settle; their own promises carry errors. */
  drain(): Promise<void> {
    return this.#tail;
  }

  /** Refuse new work immediately, then drain accepted work. */
  close(): Promise<void> {
    if (this.#state !== "open") return this.#tail;
    this.#state = "closing";
    return this.#enqueue(async () => {
      if (this.#state === "closing") this.#state = "closed";
      this.#forget();
    });
  }

  /** Terminal, retryable removal. The host must fence reopening until purge completes. */
  purge(): Promise<void> {
    if (this.#state === "purging" || this.#state === "purged") return this.#purge!;
    this.#state = "purging";
    this.#purge = this.#enqueue(async () => {
      try {
        await clearPrefixes(this.#storage, [PREFIX]);
        await this.#barrier();
        this.#forget();
        this.#state = "purged";
      } catch (error) {
        this.#forget();
        this.#state = "purge-failed";
        throw error;
      }
    });
    return this.#purge;
  }
}
