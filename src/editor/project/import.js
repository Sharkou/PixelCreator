// Reading a project back out of the file it was exported to (ADR-0073).
//
// ONE FILE, TWO READERS. `Export game…` already writes the manifest and every payload, which
// is a whole editable project; the game client plays that file, and this opens it. A second
// "project" format would only give a creator two backups to confuse.
//
// REFUSED BEFORE ANYTHING IS WRITTEN. A file from a disk may be truncated, edited by hand or
// written by a newer build, and the shell remembers what it opened last: a project that
// cannot open would come back on every reload. So everything the shell needs in order to
// start is tried here, in memory, first.

import { createResource, isFolder, isResourceId, loadScene, ResourceKind } from '../../project/mod.js';
import { openBundle } from '../../preview/bundle.js';

/**
 * Why a file was not imported, short enough to be read in a menu.
 *
 * The technical reason travels as the error's `cause`.
 */
export const ImportIssue = {
    NOT_A_PROJECT: 'This is not a Pixel Creator file',
    UNREADABLE: 'This version cannot read that file',
    EMPTY: 'There is nothing in it to open',
    NOT_KEPT: 'This browser is not keeping projects',
    NOT_STORED: 'This browser could not store it'
};

export class ImportError extends Error {

    /**
     * @param {string} issue - One of ImportIssue
     * @param {any} [cause] - What went wrong underneath
     */
    constructor(issue, cause = null) {
        super(issue, { cause });
        this.name = 'ImportError';
    }
}

/**
 * Read an exported file, or refuse it with a reason.
 *
 * @param {string} text - The file's content
 * @returns {Promise<{manifest: object, payloads: object}>} What a store needs to hold it
 */
export async function readProjectFile(text) {
    let bundle;
    try {
        bundle = globalThis.JSON.parse(text);
    } catch (error) {
        throw new ImportError(ImportIssue.NOT_A_PROJECT, error);
    }
    if (!bundle?.format || !globalThis.Array.isArray(bundle.manifest?.resources)) {
        throw new ImportError(ImportIssue.NOT_A_PROJECT);
    }

    try {
        checkManifest(bundle.manifest);
        const { project } = openBundle(bundle);

        // THE FIRST SCENE ONLY, because it is the one the shell opens on. A later scene that
        // will not load was already broken in the project this came from, and refusing the
        // whole backup over it would lose everything else.
        const [first] = project.resources(ResourceKind.SCENE);
        if (first) await loadScene(project, first.id);

        const manifest = project.serialize();
        if (manifest.resources.length === 0) throw new ImportError(ImportIssue.EMPTY);

        return { manifest, payloads: bundle.payloads ?? {} };
    } catch (error) {
        if (error instanceof ImportError) throw error;
        throw new ImportError(ImportIssue.UNREADABLE, error);
    }
}

/**
 * Check what `Project.deserialize()` takes on trust.
 *
 * It copies a manifest verbatim, which is right for one this browser wrote. In a file, a
 * folder inside itself would hang every walk of the tree.
 */
function checkManifest({ id, resources }) {
    if (id !== undefined) checkId(id);

    const entries = new globalThis.Map();
    for (const entry of resources) {
        checkId(entry?.id);
        if (entries.has(entry.id)) throw new Error(`Two resources share the id ${entry.id}`);
        createResource(entry);
        entries.set(entry.id, entry);
    }

    for (const entry of resources) {
        const above = new globalThis.Set([entry.id]);
        for (let parent = entry.parent ?? null; parent !== null; parent = entries.get(parent).parent ?? null) {
            if (!isFolder(entries.get(parent)) || above.has(parent)) {
                throw new Error(`${entry.id} is not filed in a folder that exists`);
            }
            above.add(parent);
        }
    }
}

/** An identity becomes part of a storage key, whose separator is the null character. */
function checkId(id) {
    if (!isResourceId(id) || id.includes('\u0000')) throw new Error('An identifier is not usable');
}
