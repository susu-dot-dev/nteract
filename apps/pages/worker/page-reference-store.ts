import * as A from "@automerge/automerge";
import { normalizeReadAgentId, type AgentId } from "../model/agent-id.ts";
import { concat, DocStore, type ByteStore, type DocStoreOptions } from "../sync/doc-store.ts";
import { PlainByteStore, clearPrefixes, type PagesDurableObjectStorage } from "./plain-sync.ts";
import { actorPairKey } from "./profile-display.ts";

// Normative Page-host-local references, not a synced Page family document.
// The caller supplies validated, canonical person identities and verified
// agent associations. This store neither stores names nor grants authority.
const PREFIX = "page-references/";
const DOCUMENT = "references";

export type PageReferencePair = { principal: string; agentId: string };
export type PageReferences = {
  people?: readonly string[];
  agents?: readonly PageReferencePair[];
};
export type PageReferenceIntersection = {
  people: string[];
  agents: { principal: string; agentId: AgentId }[];
};

type ReferenceDoc = {
  people: Record<string, boolean>;
  agents: Record<string, Record<string, boolean>>;
};
type Lifecycle = "open" | "closing" | "closed" | "purging" | "purge-failed" | "purged";

const personKey = (principal: string) => `p${principal}`;
const agentKey = (agentId: string) => `a${agentId}`;
const has = (map: object, key: string) => Object.prototype.hasOwnProperty.call(map, key);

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
  #bytes: ByteStore;
  #options: DocStoreOptions;
  #store: DocStore;
  #doc: A.Doc<ReferenceDoc> | null = null;
  #tail: Promise<void> = Promise.resolve();
  #state: Lifecycle = "open";
  #purge: Promise<void> | null = null;

  constructor(storage: PagesDurableObjectStorage, options: DocStoreOptions = {}) {
    this.#storage = storage;
    const plain = new PlainByteStore(storage);
    this.#bytes = {
      load: (key) => plain.load(PREFIX + key),
      saveMany: (entries) => plain.saveMany(entries.map(([key, value]) => [PREFIX + key, value])),
      remove: (key) => plain.remove(PREFIX + key),
      list: async (prefix) =>
        (await plain.list(PREFIX + prefix)).map((key) => key.slice(PREFIX.length)),
    };
    this.#options = options;
    this.#store = new DocStore(this.#bytes, options);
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
    if (this.#doc) A.free(this.#doc);
    this.#doc = null;
    this.#store = new DocStore(this.#bytes, this.#options);
  }

  async #load(): Promise<A.Doc<ReferenceDoc>> {
    if (this.#doc) return this.#doc;
    const stored = await this.#store.read(DOCUMENT);
    if (stored && stored.manifest.format !== "automerge")
      throw new Error("Invalid reference document format");
    const doc = stored
      ? A.load<ReferenceDoc>(
          concat([stored.snapshot, ...stored.chunks].filter((v): v is Uint8Array => v !== null)),
        )
      : A.from<ReferenceDoc>({ people: {}, agents: {} });
    try {
      if (
        !doc.people ||
        typeof doc.people !== "object" ||
        !doc.agents ||
        typeof doc.agents !== "object"
      )
        throw new Error("Invalid reference document");
      // A rejected put may have published a manifest without its barrier.
      await this.#barrier();
      this.#doc = doc;
      return doc;
    } catch (error) {
      A.free(doc);
      throw error;
    }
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
        const base = await this.#load();
        const missingPeople = refs.people.filter(
          (principal) => !has(base.people, personKey(principal)),
        );
        const missingAgents = refs.agents.filter(({ principal, agentId }) => {
          const pairs = base.agents[personKey(principal)];
          return !pairs || !has(pairs, agentKey(agentId));
        });
        if (missingPeople.length || missingAgents.length) {
          const clone = A.clone(base);
          let next = clone;
          let adopted = false;
          try {
            next = A.change(clone, (doc) => {
              for (const principal of missingPeople) doc.people[personKey(principal)] = true;
              for (const { principal, agentId } of missingAgents) {
                const key = personKey(principal);
                if (!doc.agents[key]) doc.agents[key] = {};
                doc.agents[key]![agentKey(agentId)] = true;
              }
            });
            const stored = await this.#store.open(DOCUMENT);
            const bytes = stored ? concat(A.getChanges(base, next)) : A.save(next);
            await this.#store.append(DOCUMENT, bytes, A.getHeads(next));
            if (this.#store.wantsCompaction(DOCUMENT))
              await this.#store.compact(DOCUMENT, A.save(next), A.getHeads(next));
            await this.#barrier();
            this.#doc = next;
            adopted = true;
            A.free(base);
          } finally {
            if (!adopted) A.free(next);
          }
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
        const doc = await this.#load();
        return {
          people: refs.people.filter((principal) => has(doc.people, personKey(principal))),
          agents: refs.agents.filter(({ principal, agentId }) => {
            const pairs = doc.agents[personKey(principal)];
            return !!pairs && has(pairs, agentKey(agentId));
          }),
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
        // Make the document unreachable before deleting objects it may name.
        await this.#bytes.remove(`sync/${DOCUMENT}/m`);
        await this.#bytes.remove(`sync/${DOCUMENT}/m2`);
        await this.#barrier();
        await clearPrefixes(this.#storage, [`plain/${PREFIX}`]);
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
