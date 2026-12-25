import { ApiError } from "./api";
import { dataScope, isDemo, type Db } from "./db";

export const largeTransaction = 500;
export const needsReview = `t.review_state <> 'reviewed' AND
  (t.review_state = 'new' OR t.is_uncategorized = 1 OR abs(t.amount) >= ${largeTransaction})`;

export type Tag = { id: number; name: string };
export type ReviewReason = "New" | "Uncategorized" | "Large amount";

export function listTags(db: Db, source: string) {
  return db.prepare("SELECT id, name FROM tags WHERE source=? ORDER BY name_key").all(source) as Tag[];
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function markReviewed(db: Db, value: unknown) {
  if (!Array.isArray(value) || !value.length || !value.every(positiveId)) {
    throw new ApiError("Select valid transactions to review.");
  }
  const ids = [...new Set(value)];
  return db.transaction(() => {
    const scope = dataScope(isDemo(db));
    const filter = `${scope} AND id IN (SELECT value FROM json_each(?))`;
    const encoded = JSON.stringify(ids);
    const { count } = db.prepare(`SELECT count(*) AS count FROM transactions WHERE ${filter}`).get(encoded) as { count: number };
    if (count !== ids.length) throw new ApiError("Transaction not found.", 404);
    db.prepare(`UPDATE transactions SET review_state='reviewed' WHERE ${filter}`).run(encoded);
    return { reviewed: count };
  }).immediate();
}

export function updateTransactionTags(db: Db, id: number, { action, tagId, name }: Record<string, unknown>) {
  return db.transaction(() => {
    const demo = isDemo(db);
    const source = demo ? "demo" : "real";
    if (!db.prepare(`SELECT 1 FROM transactions WHERE id=? AND ${dataScope(demo)}`).get(id)) {
      throw new ApiError("Transaction not found.", 404);
    }
    let tag: Tag | undefined;
    if (action === "create") {
      const label = typeof name === "string" ? name.trim().normalize("NFC") : "";
      if (!label || label.length > 40) throw new ApiError("Enter a tag name (1–40 characters).");
      const key = label.toLowerCase();
      db.prepare("INSERT INTO tags (source, name, name_key) VALUES (?, ?, ?) ON CONFLICT(source, name_key) DO NOTHING")
        .run(source, label, key);
      tag = db.prepare("SELECT id, name FROM tags WHERE source=? AND name_key=?").get(source, key) as Tag;
    } else if ((action === "add" || action === "remove") && positiveId(tagId)) {
      tag = db.prepare("SELECT id, name FROM tags WHERE source=? AND id=?").get(source, tagId) as Tag | undefined;
      if (!tag) throw new ApiError("Tag not found.", 404);
    } else {
      throw new ApiError("Invalid tag action.");
    }
    if (action === "remove") {
      db.prepare("DELETE FROM transaction_tags WHERE transaction_id=? AND tag_id=?").run(id, tag.id);
    } else {
      db.prepare("INSERT OR IGNORE INTO transaction_tags (transaction_id, tag_id) VALUES (?, ?)").run(id, tag.id);
    }
    return { tag };
  }).immediate();
}
