// Keeping a project after the tab closes (ADR-0020 §4, finally implemented).
//
// WHAT WAS ACTUALLY MISSING. `ResourceStore` was written as an interface with "several
// implementations, none of them in the Core: memory, IndexedDB, HTTP" — and only the first
// was ever built. So every project Pixel Creator has ever made lived in a `Map` and died
// with the tab. Nothing about the interface was wrong; what was missing was a second
// implementation of it, and this is that.
//
// A STORE IS SPLIT IN TWO, AND ONLY THE THIN HALF NEEDS A BROWSER. `PersistentResourceStore`
// holds all the reasoning — what a key is, how a manifest stays in order, what a delete
// removes — and reaches a KEY-VALUE AREA for the four operations any store of bytes has.
// `IndexedDbArea` is that area in a browser and is forty lines; `MemoryArea` is that area in
// a test. So the logic is verified under Node against a real area rather than against a
// simulated database, which is the same seam `ImageCache` draws around `createImageBitmap`
// and `HtmlAudioOutput` draws around `new Audio()` (ADR-0062 §2).
//
// THE MANIFEST IS ONE RECORD; A PAYLOAD IS ONE RECORD EACH. That is ADR-0020 §4 written down:
// opening a project reads the manifest and nothing else, and a project with two hundred
// sprites opens as fast as one with two. It is also what keeps ORDER correct — a manifest is
// an ordered list and a key-value area has no order of its own, so the order is data rather
// than an accident of when things were written.
//
// ONE DATABASE, MANY PROJECTS. Every key is prefixed with the project's own identity, so a
// library of projects is one area and a store is a view of it. Nothing about a project is
// derived from its name (ADR-0010): renaming one rewrites a field, never a key.

import { ResourceStore } from './store.js';
import { MANIFEST_VERSION } from './project.js';

/**
 * The character that separates the two halves of a key. An identifier cannot hold it.
 *
 * WRITTEN AS AN ESCAPE, AND IT HAS TO BE. Typed literally it is the same string at run time
 * and the file stops being TEXT: `grep` answers "Binary file … matches" instead of the line,
 * `git diff` refuses to show the hunk, and every tool that scans sources skips it silently.
 * This file was binary to git for exactly that reason; `interpreter.js` records the same trap
 * beside its own `portKey()`.
 */
const SEPARATOR = '\u0000';

/** Where a project's manifest lives, and where its payloads live. */
const MANIFEST = 'manifest';
const PAYLOAD = 'payload';

/**
 * What a key-value area must do.
 *
 * FOUR OPERATIONS, AND NOT ONE MORE. Anything a store needs beyond these — ordering,
 * prefixes, what a manifest is — is reasoning, and reasoning belongs above this line where
 * it can be tested without a database.
 *
 * @typedef {object} KeyValueArea
 * @property {(key: string) => Promise<any>} get
 * @property {(key: string, value: any) => Promise<void>} put
 * @property {(key: string) => Promise<boolean>} remove
 * @property {(prefix: string) => Promise<string[]>} keys
 */

export class MemoryArea {

    #values = new globalThis.Map();

    /**
     * Read one value.
     * @param {string} key - The key
     * @returns {Promise<any>} The value, or null
     */
    async get(key) {
        return this.#values.has(key) ? this.#values.get(key) : null;
    }

    /**
     * Write one value.
     * @param {string} key - The key
     * @param {any} value - What to store
     * @returns {Promise<void>} When it is written
     */
    async put(key, value) {
        this.#values.set(key, value);
    }

    /**
     * Forget one value.
     * @param {string} key - The key
     * @returns {Promise<boolean>} True when something was there
     */
    async remove(key) {
        return this.#values.delete(key);
    }

    /**
     * Every key starting with a prefix, in the order they were written.
     * @param {string} [prefix] - What they must start with
     * @returns {Promise<string[]>} The keys
     */
    async keys(prefix = '') {
        return [...this.#values.keys()].filter(key => key.startsWith(prefix));
    }
}

export class PersistentResourceStore extends ResourceStore {

    #area;
    #project;

    /**
     * Every mutation, in the order it was asked for.
     *
     * A STORE IS ASYNCHRONOUS AND ITS CALLERS ARE NOT (ADR-0020 §4). `Project.add()` writes
     * and moves on without awaiting — it is a synchronous model mutation, and it is right to
     * be — so two writes and a manifest save can be in flight at once. Each of them is a
     * read-modify-write of the same manifest record, so running them concurrently would let
     * the LAST TO FINISH win rather than the last to be asked, and a resource created just
     * before a save could vanish from the manifest that was meant to contain it.
     *
     * A chain, not a lock: operations run in call order, one at a time, and a caller that
     * does await gets the answer after everything asked before it has landed.
     */
    #queue = globalThis.Promise.resolve();

    /**
     * Create a store over a key-value area.
     *
     * @param {KeyValueArea} area - Where the bytes go
     * @param {string} project - The identity of the project this is a view of
     */
    constructor(area, project) {
        super();
        if (!area) throw new TypeError('PersistentResourceStore: an area is required');
        if (!project) throw new TypeError('PersistentResourceStore: a project identity is required');

        this.#area = area;
        this.#project = project;
    }

    /** The project this store holds. */
    get project() {
        return this.#project;
    }

    /**
     * Every manifest entry the store holds, in order.
     * @returns {Promise<object[]>} The entries
     */
    async list() {
        return (await this.#manifest()).resources ?? [];
    }

    /**
     * Read a payload.
     *
     * AFTER EVERYTHING ASKED BEFORE IT, exactly as `manifest()` is, and for the same reason.
     * `write()` is queued and its callers do not await, so a read issued straight after a
     * save — which is precisely what pressing Preview does — reached the area first and
     * answered the payload from BEFORE the save. One queue, every path through it.
     *
     * @param {string} id - The ResourceId
     * @returns {Promise<any>} The payload, or null
     */
    read(id) {
        if (!id) return globalThis.Promise.resolve(null);

        return this.#serial(async () => {
            const record = await this.#area.get(this.#key(PAYLOAD, id));
            return record === undefined ? null : record;
        });
    }

    /**
     * Persist a resource and its payload.
     *
     * THE ENTRY GOES IN TOO, AND IN PLACE. A store whose manifest only caught up on the next
     * autosave would lose a resource created in the last second before a tab closed — and
     * "mostly saved" is the one thing a save must never be. Replacing an entry keeps its
     * rank; a new one is appended, which is where `Project` puts it as well.
     *
     * @param {object} resource - The manifest entry
     * @param {any} payload - The content
     * @returns {Promise<object>} The stored entry
     */
    write(resource, payload = null) {
        if (!resource?.id) throw new TypeError('PersistentResourceStore.write: expected a resource with an id');

        return this.#serial(async () => {
            await this.#area.put(this.#key(PAYLOAD, resource.id), payload);

            const manifest = await this.#manifest();
            const resources = manifest.resources ?? [];
            const at = resources.findIndex(entry => entry.id === resource.id);

            if (at === -1) resources.push(resource);
            else resources[at] = resource;

            await this.#save({ ...manifest, resources });
            return resource;
        });
    }

    /**
     * Forget a resource, entry and payload together.
     * @param {string} id - The ResourceId
     * @returns {Promise<boolean>} True when something was removed
     */
    delete(id) {
        if (!id) return globalThis.Promise.resolve(false);

        return this.#serial(async () => {
            const removed = await this.#area.remove(this.#key(PAYLOAD, id));
            const manifest = await this.#manifest();
            const resources = (manifest.resources ?? []).filter(entry => entry.id !== id);

            const found = resources.length !== (manifest.resources ?? []).length;
            if (found) await this.#save({ ...manifest, resources });

            return removed || found;
        });
    }

    /**
     * Replace the whole manifest.
     *
     * WHAT AN AUTOSAVE WRITES, AND WHY `write()` IS NOT ENOUGH ON ITS OWN. Renaming a
     * resource, moving one into a folder and reordering two of them all change the MANIFEST
     * and no payload at all — `Project` emits a `SET_PROPERTY` or a `MOVE_RESOURCE` and never
     * touches the store. So the authoritative order and every displayed name arrive here,
     * wholesale, from `project.serialize()` (ADR-0065 §2).
     *
     * @param {object} manifest - As `project.serialize()` produced it
     * @returns {Promise<object>} What was stored
     */
    saveManifest(manifest) {
        return this.#serial(async () => this.#writeManifest(manifest));
    }

    /**
     * Fill an empty store with a whole project at once (ADR-0073 §3).
     *
     * THE MANIFEST LAST, because it is what makes a project exist: `listProjects()` reads
     * manifests and nothing else, so an import interrupted halfway never appears as a project
     * with pieces missing.
     *
     * @param {object} manifest - As `project.serialize()` produced it
     * @param {object} payloads - ResourceId -> payload
     * @returns {Promise<object>} The manifest that was stored
     */
    restore(manifest, payloads) {
        return this.#serial(async () => {
            if (await this.#area.get(this.#manifestKey())) {
                throw new Error(`PersistentResourceStore.restore: ${this.#project} already holds a project`);
            }

            try {
                for (const { id } of manifest.resources) {
                    if (globalThis.Object.hasOwn(payloads, id)) {
                        await this.#area.put(this.#key(PAYLOAD, id), payloads[id]);
                    }
                }
                return await this.#writeManifest(manifest);
            } catch (error) {
                // A full quota is the likely cause, so what was written is given back. The
                // first failure is the one worth reporting, whatever the clean-up does.
                await this.#clear().catch(() => {});
                throw error;
            }
        });
    }

    async #writeManifest(manifest) {
        const stored = {
            format: manifest?.format ?? MANIFEST_VERSION,
            id: manifest?.id ?? this.#project,
            name: manifest?.name ?? '',
            resources: [...(manifest?.resources ?? [])],
            modified: Date.now()
        };

        await this.#save(stored);
        return stored;
    }

    /**
     * The manifest, in the shape `Project.deserialize()` takes.
     * @returns {Promise<object>} The manifest
     */
    async manifest() {
        // AFTER EVERYTHING ASKED BEFORE IT. Reading a manifest while a write is still in the
        // queue would answer the state before that write, which is the very confusion the
        // queue exists to remove.
        return this.#serial(() => this.#manifest());
    }

    /**
     * How many bytes a payload occupies.
     * @param {string} id - The ResourceId
     * @returns {Promise<number|null>} The size, or null
     */
    async size(id) {
        const payload = await this.read(id);
        if (payload === null || payload === undefined) return null;

        if (payload instanceof globalThis.ArrayBuffer) return payload.byteLength;
        if (globalThis.ArrayBuffer?.isView(payload)) return payload.byteLength;

        const text = typeof payload === 'string' ? payload : globalThis.JSON.stringify(payload);
        return typeof text === 'string' ? new globalThis.TextEncoder().encode(text).length : null;
    }

    /** Remove every trace of this project from the area. */
    destroy() {
        return this.#serial(() => this.#clear());
    }

    async #clear() {
        for (const key of await this.#area.keys(`${this.#project}${SEPARATOR}`)) {
            await this.#area.remove(key);
        }
    }

    /**
     * Run one operation after everything asked before it.
     *
     * A FAILURE DOES NOT BREAK THE CHAIN. The rejection reaches the caller that asked, and
     * the queue carries on — one quota error must not stop every later save in the session.
     */
    #serial(operate) {
        const next = this.#queue.then(operate, operate);
        this.#queue = next.then(() => undefined, () => undefined);
        return next;
    }

    #key(kind, id) {
        return `${this.#project}${SEPARATOR}${kind}${SEPARATOR}${id}`;
    }

    #manifestKey() {
        return `${this.#project}${SEPARATOR}${MANIFEST}`;
    }

    async #manifest() {
        const stored = await this.#area.get(this.#manifestKey());
        return stored ?? { format: MANIFEST_VERSION, id: this.#project, name: '', resources: [] };
    }

    async #save(manifest) {
        await this.#area.put(this.#manifestKey(), manifest);
    }
}

/**
 * Every project an area holds, newest first.
 *
 * WHAT AN OPENING SCREEN READS. It is one pass over the manifest keys — no payload is
 * touched — so listing fifty projects costs fifty small reads rather than every sprite in
 * all of them (ADR-0020 §4).
 *
 * @param {KeyValueArea} area - Where the projects live
 * @returns {Promise<Array<{id: string, name: string, modified: number, resources: number}>>} The list
 */
export async function listProjects(area) {
    const found = [];

    for (const key of await area.keys('')) {
        if (!key.endsWith(`${SEPARATOR}${MANIFEST}`)) continue;

        const manifest = await area.get(key);
        if (!manifest?.id) continue;

        found.push({
            id: manifest.id,
            name: manifest.name ?? '',
            modified: manifest.modified ?? 0,
            resources: (manifest.resources ?? []).length
        });
    }

    return found.sort((first, second) => second.modified - first.modified);
}
