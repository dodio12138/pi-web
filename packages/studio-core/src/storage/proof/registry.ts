// M0 PROOF SCHEMA. It exists to prove dependency keys (C-05), full-text search
// and index rebuilding (ST-004A) and is not the registry index: M1 starts from
// its own first migration.

import { canonicalize, compareCodeUnits } from "#protocol/canonical.ts";
import { revisionDigest } from "#protocol/digest.ts";
import { formatResourceKey } from "#protocol/ids.ts";
import type { ResourceManifest } from "#protocol/manifest.ts";
import type { ReadHandle, WriteHandle } from "#storage/connection.ts";
import { defineDatabase } from "#storage/definition.ts";
import { indexText, matchQuery } from "#storage/search-text.ts";

export const registryProof = defineDatabase({
  name: "m0RegistryProof",
  applicationId: 0x53744d03,
  authority: "rebuildable",
  migrations: [{
    version: 1,
    name: "revisions and dependencies",
    sql: `
      CREATE TABLE revisions (digest TEXT PRIMARY KEY, resource_key TEXT NOT NULL) STRICT;
      -- C-05: the key follows from the revision's content, so a rebuilt index has the same rows.
      CREATE TABLE dependencies (
        from_revision TEXT NOT NULL REFERENCES revisions(digest) ON DELETE CASCADE, ord INTEGER NOT NULL CHECK (ord >= 0),
        target_resource_key TEXT NOT NULL, type TEXT NOT NULL CHECK (type IN ('required', 'optional', 'conflict')), range TEXT NOT NULL, feature TEXT,
        PRIMARY KEY (from_revision, ord)
      ) STRICT, WITHOUT ROWID;
      -- No foreign key on the target: its source may not have been read yet.
      CREATE INDEX dependencies_target ON dependencies(target_resource_key);
    `,
  }, {
    version: 2,
    name: "search",
    sql: `
      CREATE TABLE search_documents (
        doc_rowid INTEGER PRIMARY KEY AUTOINCREMENT, doc_id TEXT NOT NULL UNIQUE, scope_id TEXT NOT NULL
      ) STRICT;
      CREATE INDEX search_documents_scope ON search_documents(scope_id);
      CREATE VIRTUAL TABLE search_fts USING fts5(title, body, tokenize = 'ascii');
      -- Otherwise a deleted document's words stay in the index until a later merge.
      INSERT INTO search_fts(search_fts, rank) VALUES ('secure-delete', 1);
      CREATE TRIGGER search_document_deleted AFTER DELETE ON search_documents
      BEGIN DELETE FROM search_fts WHERE rowid = OLD.doc_rowid; END;
    `,
  }],
});

export function indexRevision(handle: WriteHandle, manifest: ResourceManifest): void {
  const digest = revisionDigest(manifest);
  const { libraryId, resourceId } = manifest.identity;
  if (handle.run("INSERT INTO revisions (digest, resource_key) VALUES (?, ?) ON CONFLICT DO NOTHING", digest, formatResourceKey({ libraryId, resourceId })) === 0) return;
  // The order the revision digest uses, so the same content always gets the same `ord`.
  [...manifest.dependencies]
    .sort((a, b) => compareCodeUnits(canonicalize(a), canonicalize(b)))
    .forEach((dependency, ord) => handle.run(
      "INSERT INTO dependencies (from_revision, ord, target_resource_key, type, range, feature) VALUES (?, ?, ?, ?, ?, ?)",
      digest, ord, formatResourceKey(dependency.target), dependency.type, dependency.range, dependency.feature ?? null));
}

export interface SearchDocument {
  docId: string;
  scopeId: string;
  title: string;
  body: string;
}

/** Adds a document or replaces the one with its ID. */
export function indexDocument(handle: WriteHandle, { docId, scopeId, title, body }: SearchDocument): void {
  removeDocument(handle, docId);
  const { doc_rowid: rowid } = handle.get<{ doc_rowid: number }>("INSERT INTO search_documents (doc_id, scope_id) VALUES (?, ?) RETURNING doc_rowid", docId, scopeId)!;
  handle.run("INSERT INTO search_fts (rowid, title, body) VALUES (?, ?, ?)", rowid, indexText(title), indexText(body));
}

export function removeDocument(handle: WriteHandle, docId: string): void {
  handle.run("DELETE FROM search_documents WHERE doc_id = ?", docId);
}

/**
 * Best matches first, only from the scopes the caller may read; it names them
 * all, and none means no results. No score is returned: bm25 counts words over
 * every scope, so its value would tell something about the others.
 */
export function searchDocuments(handle: ReadHandle, query: string, scopeIds: readonly string[], limit = 20): string[] {
  const match = matchQuery(query);
  if (match === null) return [];
  return handle.all<{ doc_id: string }>(`
    SELECT doc_id FROM search_fts JOIN search_documents ON doc_rowid = search_fts.rowid
    WHERE search_fts MATCH ? AND scope_id IN (SELECT value FROM json_each(?))
    ORDER BY bm25(search_fts, 4.0, 1.0), doc_id LIMIT ?`,
  match, JSON.stringify(scopeIds), limit).map((row) => row.doc_id);
}
