// Four ways to search the same corpus, so they can be compared (M0-ADR-0012).
import { DatabaseSync } from "node:sqlite";
import { indexText, matchQuery } from "../../src/storage/index.ts";

const words = (query) => query.normalize("NFKC").split(/\s+/u).filter((word) => /[\p{L}\p{N}]/u.test(word));
const quoted = (word) => `"${word.replaceAll('"', '""')}"`;
const plainQuery = (query) => words(query).map(quoted).join(" AND ") || null;
const normal = (text) => text.normalize("NFKC");

function ftsTable(tokenize, prepare, toQuery) {
  return (documents) => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE VIRTUAL TABLE fts USING fts5(id UNINDEXED, title, body, tokenize = "${tokenize}")`);
    const insert = db.prepare("INSERT INTO fts VALUES (?, ?, ?)");
    for (const { docId, title, body } of documents) insert.run(docId, prepare(title), prepare(body));
    const select = db.prepare("SELECT id FROM fts WHERE fts MATCH ? ORDER BY id");
    return (query) => {
      const match = toQuery(query);
      return match === null ? [] : select.all(match).map(({ id }) => id);
    };
  };
}

/** Trigram for words of three characters or more; a scan of every row when one is shorter. */
function trigramWithScan(documents) {
  const trigram = CANDIDATES.trigram(documents);
  const rows = documents.map(({ docId, title, body }) => ({ docId, text: normal(`${title}\n${body}`).toLowerCase() }));
  return (query) => (words(query).every((word) => [...word].length >= 3) ? trigram(query)
    : rows.filter(({ text }) => words(query).every((word) => text.includes(word.toLowerCase()))).map(({ docId }) => docId));
}

export const CANDIDATES = {
  unicode61: ftsTable("unicode61", normal, plainQuery),
  trigram: ftsTable("trigram", normal, plainQuery),
  trigramWithScan,
  charactersAndPairs: ftsTable("ascii", indexText, matchQuery),
};

/** Per group of queries: documents expected, found of those, and found but not expected. */
export function measure(search, queries) {
  const groups = {};
  const wrong = [];
  for (const { group, query, expected } of queries) {
    const hits = search(query);
    const found = expected.filter((id) => hits.includes(id)).length;
    const falseHits = hits.filter((id) => !expected.includes(id));
    const total = (groups[group] ??= { expected: 0, found: 0, falseHits: 0 });
    total.expected += expected.length;
    total.found += found;
    total.falseHits += falseHits.length;
    if (found < expected.length || falseHits.length > 0) wrong.push({ query, missed: expected.filter((id) => !hits.includes(id)), falseHits });
  }
  return { groups, wrong };
}
