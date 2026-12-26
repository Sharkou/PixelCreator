# ADR-0073 — An exported game opens back up

- **Status:** **accepted** (2026-12-26)
- **Decides:** which file the Editor imports; what identity an imported project has; when a file is
  refused; where the refusal is said
- **Depends on:** ADR-0010 (an identity is never a name), ADR-0020 (Resource, asynchronous store),
  ADR-0042 (a bundle is a format), ADR-0054 (say what is true), ADR-0065 (a project outlives the
  tab), ADR-0066 (a game is a file)
- **Amends:** ADR-0065 §5, which held that re-importing a project needs an identifier-remapping
  pass — see §2
- **Does not decide:** importing one resource from another project, merging two versions of a
  project, migrating older formats — see §5

---

## 1. The defect, and the file that already existed

A project lives in one browser. Clearing the site's data deleted it, and the file the user guide
called "your backup" could be played but not edited.

Yet that file was already complete. `bundleProject()` writes the whole manifest and every payload,
because a game is a project rather than a scene (ADR-0042 §2). Only a reader was missing.

> **One file, two readers. The game client plays a `.pxgame.json`; the Editor opens it.**

No second format, no `BUNDLE_FORMAT` change, and every file exported before this decision can be
imported.

---

## 2. The project may get a new identity; its resources keep theirs

ADR-0020 §1 says that copying a project keeps its ids, and that a collision is only conceivable when
a resource is imported **into another project**. A whole project never meets that case: every
storage key starts with the project's own identity (ADR-0065), so two projects may hold the same
`ResourceId` without seeing each other. Remapping would mean rewriting references inside scenes,
graphs, prefabs, clips and tilesets, for no benefit.

What can collide is the project itself:

| In this browser | What the import does |
|---|---|
| The project is not here | It comes back as itself: same identity, same name |
| The project is already here | A **copy** is added, with a new identity and a numbered name (`My Game 2`) |

**Nothing already stored is ever replaced.** The project in the browser may be newer than the file,
and a creator picking a backup has not said they want to lose what came after it.

---

## 3. Refused before writing, and written manifest last

The shell remembers the last project it opened. Importing one it cannot open would bring the failure
back on every reload. So the file is first opened in memory, up to and including the scene the shell
starts on.

| Refused | Because |
|---|---|
| Not JSON, or not a bundle | It is some other file |
| An unknown format or resource kind; a first scene that does not load | This build cannot open it |
| Duplicate or unusable ids; a folder inside itself or missing | The manifest would hang or hide part of the tree |
| No resources | The library does not open an empty project |
| A browser that keeps nothing | Opening is a reload (ADR-0065 §4), which would lose the import |

A later scene, or a `.px`, that does not load is **not** a reason to refuse: it was already broken
in the project the file came from, and refusing would cost everything else.

`PersistentResourceStore.restore()` writes the payloads, then the manifest. A project exists once
its manifest does, so an interrupted import is never listed half-finished. If the store refuses a
write, what was written is removed.

---

## 4. Where it is

*Projects ▸ Import project…*, beside *New Project*. An accepted file opens straight away, through
the same reload as any other project. A refusal is shown in a menu under the button that was
pressed, in one short sentence; the technical cause goes to the console.

---

## 5. What this ADR does not decide

| Open point | Why |
|---|---|
| **Importing one resource from another project** | This is where ids can collide, and where ADR-0020's remapping pass is still needed |
| **Merging a file into the project it came from** | It requires choosing between two versions of each resource |
| **Migrating older formats** | There is none to migrate: `BUNDLE_FORMAT` has never changed |
| **Reminding a creator to export** | An interface decision of its own |

---

## 6. Counter-tests

| Verified | Where |
|---|---|
| A project comes back whole into an empty browser, under its own identity | `editor/project/import.test.js` |
| Importing it again makes copies, and leaves the newer original untouched | the same |
| Editing the copy does not reach the original, although they share resource ids | the same |
| Foreign files, unknown formats and damaged manifests are refused, and nothing is written | the same |
| A broken scene past the first does not cost the whole backup | the same |
| A browser that keeps nothing refuses the import | the same |
| A store that fills up halfway is left empty | the same |
| `restore()` refuses a store that already holds a project, and writes the manifest last | `project/persistence.test.js` |

---

## 7. Rejected alternatives

| Alternative | Why not |
|---|---|
| **A separate project format** | It would hold the same bytes, and give a creator two backups to choose between |
| **Always minting a new project identity** | A restored project would not be the project that was lost |
| **Replacing the stored project, after a confirmation** | One wrong click would destroy the newer version; a copy costs only storage |
| **Remapping every resource id** | A rewrite of every reference in every payload, to prevent a collision that cannot happen |

---

## 8. Consequences

### Positive

- A project survives cleared browser data, and moves to another browser or machine.
- Files exported before this decision work.

### Negative

- **An exported game is editable by anyone who has the file.** This was already true of its
  contents; the Editor now makes it easy.
- Importing twice leaves two copies, and the Editor has no way to delete a project yet.
- The file is held in memory while it is checked, so a very large project needs the room.
