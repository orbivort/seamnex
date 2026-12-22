# Catalog repository format

The platform serves a catalogue it does not own. A catalogue is a directory of JSON files on the host,
read by `POST /catalog/reload` and projected into `catalog_entry` and `env_schema_var`. This page is
that on-disk contract: what the loader reads, what it refuses, and how it labels a revision.

This repository ships no catalogue content. The reference checkout is
[`orbivort/seamnex-catalog`](https://github.com/orbivort/seamnex-catalog) (ADR-BE-42); fetch it with
`pnpm catalog:sync`, clone it by hand, or place a checkout at the configured path.

## Where the loader looks

`SEAMNEX_CATALOG_REPO_PATH` names the repository root. Relative values resolve against the repository
root, not the working directory, so `./temp/catalog-repo` in `.env` means the checkout's own `temp/`.
The seed and the API resolve it identically.

| Path                     | Holds                                 | Schema                |
| ------------------------ | ------------------------------------- | --------------------- |
| `catalog/<KEY>.json`     | one catalog entry per file            | `CatalogEntrySchema`  |
| `catalog/env/<KEY>.json` | one environment declaration per entry | `EnvSchemaFileSchema` |

`env/` is a subdirectory, never a sibling: every `*.json` directly under `catalog/` is read as an
entry. If `catalog/` is absent, the tree is "no catalogue": the revision is `absent` and nothing is
reconciled.

## Rules a file must satisfy

- **One document per identity.** `key` is the identity; duplicates resolve last-filename-wins in the
  loader, and the seed refuses to create one.
- **A composed key is its filename.** For a key such as `D01-02`, the filename stem must equal the
  declared `key`; a mismatch is refused by name and declared key.
- **A declaration names its entry.** `entryKey` must equal the filename stem, or the projector refuses
  it.
- **The served schema decides.** Files are parsed with the schema the API publishes, so a document the
  console could not render is rejected before projection.
- **A refused file is not a deleted one.** Parse failures are reported in `invalid[]` and their
  identities are protected from removal.

## Revision labels

| Condition            | Label                                                       |
| -------------------- | ----------------------------------------------------------- |
| `<root>/.git` exists | `git rev-parse HEAD`                                        |
| no `.git`            | `content-<16 hex>`, a SHA-256 over entries and declarations |
| `catalog/` absent    | `absent`                                                    |

The content hash covers both artefact kinds, so an environment-only edit produces a new revision and
a warm reload that finds no change writes nothing.

`pnpm db:seed` records a per-file `content-<16 hex>` because it projects single documents, not the
tree. The first reload reports those rows as `updated`; a checkout fetched by `catalog:sync` has a
`.git`, so the same rows move to the commit on the first reload.

## Reconciliation

A reload projects what the tree declares and deletes rows whose keys the tree no longer declares. A
declaration whose entry document is missing cannot be projected and is reported as refused.

## Where the catalogue comes from

Acquisition is a server operation: the request that swaps the tree also records `catalog_commit` and
reconciles the projection.

| Path                                                            | Use                                                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `POST /catalog/sync`                                            | fetch a tag, swap it into the working tree, reload in one go                                |
| Catalog → "Sync from source"                                    | the same request, with the ref pre-filled and the receipt shown                             |
| `pnpm catalog:sync --ref <tag>`                                 | the same request from a script, given `SEAMNEX_API_TOKEN`                                   |
| `git clone --depth 1 --branch <tag> <mirror> temp/catalog-repo` | air-gapped hosts, then `pnpm db:seed` (documents) and `pnpm catalog:project` (declarations) |

The source URL is deployment configuration (`SEAMNEX_CATALOG_SOURCE_URL`), never a request field. An
empty value is supported: the console action is disabled and explains what to run instead.

`pnpm db:seed` projects the checkout's documents into an empty `catalog_entry` and writes no files. It
exits 0 when there is no checkout, naming `catalog:sync`; it fails when a checkout exists but yields no
parseable document.

`pnpm check:catalog` reads the same checkout, derives the key set from the documents, and asserts the
two halves pair up: every document has a declaration and vice versa, each document declares its own
key and pins its image, and no two documents declare one identity. A missing checkout fails the gate;
the native floor is reported as a note and enforced only with `--require-floor`.

### When the working tree is gone

Projection rows live in PostgreSQL's volume; documents live under `SEAMNEX_CATALOG_REPO_PATH` (default
`./temp/catalog-repo`). Deleting `temp/`, moving the checkout or restoring a database elsewhere can
keep one half and lose the other. Both repair steps refuse by design: `pnpm db:seed` projects only into
an empty `catalog_entry`, and `pnpm catalog:project` stops rather than report "nothing to project".

Put the checkout back at the tag the projection came from:

| Condition                         | Outcome                                                    |
| --------------------------------- | ---------------------------------------------------------- |
| `<root>/catalog` exists           | nothing to repair; the tree is the authority               |
| `catalog_entry` is empty          | `pnpm db:seed` projects the checkout                       |
| the checkout is gone              | `pnpm catalog:sync --ref <tag>` (or restore a `git clone`) |
| the tag is unknown or unreachable | refused, naming the code; nothing is written               |

Rows from a tree this repository cannot reproduce are restored from the catalogue repository or a
backup, never reconstructed by guesswork. `pnpm catalog:restore` remains only to print this guidance
and exit non-zero; it no longer restores vendored files.
