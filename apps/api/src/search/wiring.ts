import { embedderFor, type Db, type EmbeddingEnv } from '@aobtd/core';
import type { SearchPort } from '../app.js';
import { claudeSearchModel } from './model.js';
import { searchAccidents } from './service.js';

export interface SearchEnv extends EmbeddingEnv {
  /** Claude API key. Without it the search route answers 503 and nothing else changes. */
  ANTHROPIC_API_KEY?: string;
  /** Model id; defaults to DEFAULT_SEARCH_MODEL. */
  SEARCH_MODEL?: string;
}

/** Cloudflare rate limiting binding (wrangler `ratelimits`). */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** The search port for one database, or undefined when no key is set. */
export function searchFor(db: Db, env: SearchEnv, limiter?: RateLimiter): SearchPort | undefined {
  if (!env.ANTHROPIC_API_KEY) return undefined;
  const model = claudeSearchModel({ apiKey: env.ANTHROPIC_API_KEY, model: env.SEARCH_MODEL || undefined });
  return {
    run: (question, history) => searchAccidents({ db, model, embedder: embedderFor(env) }, question, history),
    ...(limiter ? { allow: async (key: string) => (await limiter.limit({ key })).success } : {}),
  };
}
