import { accidentText, encodeVector, type Db, type Embedder } from '@aobtd/core';

/** Texts per Workers AI request. */
export const EMBED_BATCH = 50;

export interface EmbedSummary {
  embedded: number;
  /** Accidents still waiting (more than `limit` were pending). */
  remaining: boolean;
}

/**
 * Embeds accidents that have no vector yet, whose vector is from another model, or that changed
 * since (a new article bumps accidents.updated_at). Newest first, at most `limit` per call, so the
 * cron spends little and the `embed` script can loop until nothing is left.
 */
export async function embedPending(db: Db, embedder: Embedder, limit = 200): Promise<EmbedSummary> {
  const { rows } = await db.query<{ id: number; location: string | null; country: string | null; aircraft: string | null }>(
    `SELECT a.id, a.location_name AS location, a.country, a.aircraft
       FROM accidents a
       LEFT JOIN accident_embeddings e ON e.accident_id = a.id
      WHERE a.lat IS NOT NULL
        AND (e.accident_id IS NULL OR e.model <> $1 OR e.updated_at < a.updated_at)
      ORDER BY a.occurred_at DESC
      LIMIT $2`,
    [embedder.model, limit + 1],
  );
  const todo = rows.slice(0, limit);
  let embedded = 0;
  for (let i = 0; i < todo.length; i += EMBED_BATCH) {
    const batch = todo.slice(i, i + EMBED_BATCH);
    const ids = batch.map((a) => a.id);
    const titles = await db.query<{ accident_id: number; title: string }>(
      `SELECT accident_id, title FROM articles
        WHERE accident_id IN (${ids.map((_, j) => `$${j + 1}`).join(', ')})
        ORDER BY accident_id, published_at`,
      ids,
    );
    const byId = new Map<number, string[]>();
    for (const r of titles.rows) byId.set(r.accident_id, [...(byId.get(r.accident_id) ?? []), r.title]);
    const vectors = await embedder.embed(batch.map((a) => accidentText({ ...a, titles: byId.get(a.id) ?? [] })));
    for (const [j, a] of batch.entries()) {
      // Delete + insert instead of an upsert: portable to TiDB's PostgreSQL gateway.
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM accident_embeddings WHERE accident_id = $1', [a.id]);
        await client.query('INSERT INTO accident_embeddings (accident_id, model, vector) VALUES ($1, $2, $3)', [
          a.id,
          embedder.model,
          encodeVector(vectors[j]!),
        ]);
        await client.query('COMMIT');
        embedded++;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
  }
  return { embedded, remaining: rows.length > limit };
}

/** Embeds everything pending, `batch` accidents per round, logging progress. Returns the total. */
export async function embedAll(db: Db, embedder: Embedder, log: (line: string) => void = console.log, batch = 200): Promise<number> {
  let total = 0;
  for (;;) {
    const { embedded, remaining } = await embedPending(db, embedder, batch);
    total += embedded;
    log(`embedded ${total} accident(s) so far`);
    if (!remaining || embedded === 0) return total;
  }
}
