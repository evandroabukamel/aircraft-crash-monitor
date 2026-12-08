/**
 * Text embeddings for the semantic part of the accident search, shared by the collector (which
 * embeds accidents) and the API (which embeds the question's topic). Provider: Cloudflare Workers
 * AI, model bge-m3 (multilingual, so a Portuguese question matches Norwegian or German titles).
 * Inside a Worker it goes through the `AI` binding; elsewhere (Node, scripts) through the REST API
 * with an account id and an API token. Only fetch is used, so it runs on both runtimes.
 */
import type { Db } from './db.js';

export const EMBEDDING_MODEL = '@cf/baai/bge-m3';

export interface Embedder {
  readonly model: string;
  /** One vector per text, in order. */
  embed(texts: string[]): Promise<Float32Array[]>;
}

/** Workers AI binding (wrangler `"ai": { "binding": "AI" }`). */
export interface AiBinding {
  run(model: string, input: { text: string[] }): Promise<unknown>;
}

export interface EmbeddingEnv {
  AI?: AiBinding;
  CLOUDFLARE_ACCOUNT_ID?: string;
  /** API token with the "Workers AI: Read" permission. */
  CLOUDFLARE_AI_TOKEN?: string;
}

/** Reads `{ data: number[][] }`, the shape bge-m3 answers with, from the binding or the REST `result`. */
function vectorsOf(output: unknown, expected: number): Float32Array[] {
  const data = (output as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length !== expected || !data.every((v) => Array.isArray(v) && v.length > 0)) {
    throw new Error(`Unexpected embedding response from ${EMBEDDING_MODEL}`);
  }
  return data.map((v: number[]) => Float32Array.from(v));
}

export function bindingEmbedder(ai: AiBinding): Embedder {
  return {
    model: EMBEDDING_MODEL,
    embed: async (texts) => (texts.length === 0 ? [] : vectorsOf(await ai.run(EMBEDDING_MODEL, { text: texts }), texts.length)),
  };
}

export function restEmbedder(accountId: string, token: string, fetchFn: typeof fetch = fetch): Embedder {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`;
  return {
    model: EMBEDDING_MODEL,
    async embed(texts) {
      if (texts.length === 0) return [];
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ text: texts }),
      });
      if (!res.ok) throw new Error(`Workers AI answered ${res.status}`);
      return vectorsOf(((await res.json()) as { result?: unknown }).result, texts.length);
    },
  };
}

/** The binding inside a Worker, the REST API with credentials, or undefined (semantic search off). */
export function embedderFor(env: EmbeddingEnv): Embedder | undefined {
  if (env.AI) return bindingEmbedder(env.AI);
  if (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_AI_TOKEN) return restEmbedder(env.CLOUDFLARE_ACCOUNT_ID, env.CLOUDFLARE_AI_TOKEN);
  return undefined;
}

// Storage: base64 of little-endian float32.

export function encodeVector(v: Float32Array): string {
  const bytes = new Uint8Array(v.length * 4);
  const view = new DataView(bytes.buffer);
  v.forEach((x, i) => view.setFloat32(i * 4, x, true));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function decodeVector(s: string): Float32Array {
  const bin = atob(s);
  const view = new DataView(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) view.setUint8(i, bin.charCodeAt(i));
  const out = new Float32Array(bin.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/** What gets embedded for one accident: the place, the aircraft and up to five titles. */
export function accidentText(a: { location: string | null; country: string | null; aircraft: string | null; titles: string[] }): string {
  const place = [a.location, a.country].filter(Boolean).join(', ');
  return [place && `Place: ${place}`, a.aircraft && `Aircraft: ${a.aircraft}`, ...a.titles.slice(0, 5)].filter(Boolean).join('\n');
}

/** Stored vectors of the given accidents for `model` (rows of another model are ignored). */
export async function loadEmbeddings(db: Db, ids: number[], model: string): Promise<Map<number, Float32Array>> {
  const out = new Map<number, Float32Array>();
  // Chunks keep the parameter list short.
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const { rows } = await db.query<{ accident_id: number; vector: string }>(
      `SELECT accident_id, vector FROM accident_embeddings
        WHERE model = $1 AND accident_id IN (${chunk.map((_, j) => `$${j + 2}`).join(', ')})`,
      [model, ...chunk],
    );
    for (const r of rows) out.set(r.accident_id, decodeVector(r.vector));
  }
  return out;
}
