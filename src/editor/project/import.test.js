// An exported file opens back into the Editor (ADR-0073).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ComponentRegistry, Object as SceneObject, Scene, Transform } from '../../core/mod.js';
import { MemoryArea, Project, ResourceKind, loadScene } from '../../project/mod.js';
import { exportGame } from '../preview.js';
import { ImportIssue } from './import.js';
import { openLibrary } from './library.js';
import { Workspace } from './workspace.js';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function registry() {
    const types = new ComponentRegistry();
    types.register(Transform);
    return types;
}

/** A project held by a library, and the file `Export game…` writes for it. */
async function exported() {
    const area = new MemoryArea();
    const library = await openLibrary({ area });
    const { project, store } = await library.create('My Game');
    const types = registry();
    const workspace = new Workspace({ components: types, project });

    const scene = new Scene('Level', { registry: types });
    scene.add(new SceneObject('Player')).addComponent(new Transform(12, 34));
    const level = workspace.create(scene);

    const folder = project.addFolder({ name: 'Assets' });
    const hero = project.add({ kind: ResourceKind.ASSET, name: 'hero.png', mime: 'image/png', parent: folder.id }, PNG);
    const mover = project.add({ kind: ResourceKind.COMPONENT, name: 'Mover.px' });
    await project.save(mover.id, { type: mover.id, properties: {}, graph: { version: 1, nodes: [], connections: [] } });

    let text = '';
    await exportGame(workspace, { save: (name, content) => { text = content; } });
    await store.saveManifest(project.serialize());

    return { area, library, project, store, level, hero, mover, text };
}

/** The exported file with one thing about it changed. */
function altered(text, change) {
    const bundle = JSON.parse(text);
    change(bundle);
    return JSON.stringify(bundle);
}

const refused = (library, text, issue) =>
    assert.rejects(() => library.importFile(text), error => error.message === issue);

test('a project whose browser was cleared comes back whole, as itself', async () => {
    const it = await exported();
    const cleared = await openLibrary({ area: new MemoryArea() });

    const added = await cleared.importFile(it.text);
    const { project, fresh } = await cleared.open(added.id);

    assert.equal(fresh, false);
    assert.equal(project.id, it.project.id);
    assert.deepEqual(project.serialize(), it.project.serialize(), 'names, order, folders and dates');
    assert.equal(await project.read(it.hero.id), PNG);
    assert.deepEqual(await project.read(it.mover.id), await it.project.read(it.mover.id));

    const scene = await loadScene(project, it.level.id, { registry: registry() });
    assert.equal(scene.roots()[0].getComponent('Transform').x, 12);
});

test('a project that is already here is copied, never replaced', async () => {
    const it = await exported();
    await it.project.save(it.hero.id, 'newer');
    const before = await it.store.manifest();

    const second = await it.library.importFile(it.text);
    const third = await it.library.importFile(it.text);

    assert.equal(new Set([it.project.id, second.id, third.id]).size, 3);
    assert.deepEqual([second.name, third.name], ['My Game 2', 'My Game 3']);
    assert.deepEqual(await it.store.manifest(), before);
    assert.equal(await it.store.read(it.hero.id), 'newer', 'the work done since the export is still there');

    // The copy shares its resource identities with the original, and nothing else.
    const { project } = await it.library.open(second.id);
    await project.save(it.hero.id, 'copy');
    assert.equal(await it.store.read(it.hero.id), 'newer');
});

test('a file that is not an exported project is refused as such', async () => {
    const { library } = await exported();

    for (const text of ['', 'not json', 'null', '42', '[]', '{}', '{"name":"package"}', '{"format":1}']) {
        await refused(library, text, ImportIssue.NOT_A_PROJECT);
    }
    assert.equal((await library.projects()).length, 1);
});

test('a file this build cannot open is refused before anything is written', async () => {
    const it = await exported();
    const area = new MemoryArea();
    const library = await openLibrary({ area });
    const folder = bundle => bundle.manifest.resources.find(entry => entry.kind === ResourceKind.FOLDER);

    const changes = {
        'a newer bundle': bundle => { bundle.format = 99; },
        'a newer manifest': bundle => { bundle.manifest.format = 99; },
        'an unknown kind': bundle => { folder(bundle).kind = 'hologram'; },
        'a scene that cannot load': bundle => { bundle.payloads[it.level.id].version = 99; },
        'a folder inside itself': bundle => { folder(bundle).parent = folder(bundle).id; },
        'a folder that is not there': bundle => { folder(bundle).parent = 'gone'; },
        'a parent that is not a folder': bundle => { folder(bundle).parent = it.level.id; },
        'an identity used twice': bundle => { folder(bundle).id = it.level.id; },
        'an entry with no identity': bundle => { bundle.manifest.resources.push(null); },
        'an identity that would forge a key': bundle => { bundle.manifest.id = 'a\u0000payload'; }
    };

    for (const [what, change] of globalThis.Object.entries(changes)) {
        await assert.rejects(
            () => library.importFile(altered(it.text, change)),
            error => error.message === ImportIssue.UNREADABLE,
            what
        );
    }
    assert.deepEqual(await area.keys(), []);
});

test('one broken scene past the first does not cost the whole backup', async () => {
    const it = await exported();
    const library = await openLibrary({ area: new MemoryArea() });

    const text = altered(it.text, bundle => {
        bundle.manifest.resources.push({ ...bundle.manifest.resources[0], id: 'broken', name: 'Broken' });
        bundle.payloads.broken = { version: 99 };
    });

    const added = await library.importFile(text);
    assert.equal((await library.open(added.id)).project.has('broken'), true);
});

test('an empty project is refused, because the library would not open it', async () => {
    const it = await exported();
    await refused(it.library, altered(it.text, bundle => { bundle.manifest.resources = []; }), ImportIssue.EMPTY);
});

test('a browser that keeps nothing says so rather than losing the import to a reload', async () => {
    const it = await exported();
    const library = await openLibrary();

    assert.equal(library.persistent, false, 'Node has no IndexedDB');
    await refused(library, it.text, ImportIssue.NOT_KEPT);
});

test('a store that fills up halfway is left as it was found', async () => {
    const it = await exported();
    const area = new MemoryArea();
    let room = 2;
    const full = {
        get: key => area.get(key),
        remove: key => area.remove(key),
        keys: prefix => area.keys(prefix),
        put: (key, value) => (room-- > 0 ? area.put(key, value) : Promise.reject(new Error('quota')))
    };

    const library = await openLibrary({ area: full });
    await refused(library, it.text, ImportIssue.NOT_STORED);
    assert.deepEqual(await area.keys(), []);
});
