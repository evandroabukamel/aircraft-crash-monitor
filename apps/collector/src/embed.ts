/**
 * Computes the embeddings the semantic search needs, for every accident that lacks one (or changed).
 * Uses the Workers AI REST API, so it needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_TOKEN:
 *
 *   cd apps/collector && npx tsx --env-file=../../.env src/embed.ts
 *
 * Applies pending migrations first. Afterwards the cron keeps new accidents embedded.
 */
import { createPool, embedderFor, migrate } from '@aobtd/core';
import { embedPending } from './embeddings.js';

const embedder = embedderFor(process.env);
if (!embedder) {
  console.error('Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_AI_TOKEN (Workers AI) to compute embeddings.');
  process.exit(2);
}

const db = createPool(undefined, 2);
try {
  await migrate(db);
  let total = 0;
  for (;;) {
    const { embedded, remaining } = await embedPending(db, embedder, 200);
    total += embedded;
    console.log(`embedded ${total} accident(s) so far`);
    if (!remaining || embedded === 0) break;
  }
  console.log(`done: ${total} accident(s) embedded with ${embedder.model}`);
} finally {
  await db.end();
}
