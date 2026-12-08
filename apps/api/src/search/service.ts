import { cosine, loadEmbeddings, type Db, type Embedder, type SearchResponse } from '@aobtd/core';
import { startActiveObservation } from '@langfuse/tracing';
import type { MemoryTurn } from './memory.js';
import type { SearchModel } from './model.js';
import { normalizePlan, type SearchFilters } from './plan.js';
import { findCandidates, loadContext, toMarker, type Candidate } from './retrieve.js';

/** Accidents the answer step reads: enough to name the main ones, few enough to keep the prompt small. */
export const CONTEXT_SIZE = 20;

export type { SearchResponse };

export interface SearchDeps {
  db: Db;
  model: SearchModel;
  /** Workers AI embedder: enables semantic ranking for questions with a topic. */
  embedder?: Embedder;
  now?: () => Date;
}

/**
 * Cosine similarity (bge-m3) from which an accident counts as matching the topic. Chosen by hand
 * on a few questions; tune it with the search evals and real traces.
 */
export const SEMANTIC_THRESHOLD = 0.5;

interface Retrieval {
  candidates: Candidate[];
  /** Candidates in relevance order when the semantic ranking ran (context is taken from the top). */
  ranked: boolean;
  mode: 'filters' | 'keywords' | 'semantic';
}

/**
 * Retrieval. Without a topic: the structured filters alone. With a topic: the filters narrow the
 * candidates, then accidents are kept when their titles contain one of the multilingual keywords
 * (lexical) or their embedding is close to the topic's (semantic), best match first. Any failure
 * of the embedding side falls back to the keywords.
 */
async function retrieve(deps: SearchDeps, filters: SearchFilters, topic: string | null): Promise<Retrieval> {
  if (!topic || (filters.keywords.length === 0 && !deps.embedder)) {
    return { candidates: await findCandidates(deps.db, filters, false), ranked: false, mode: 'filters' };
  }
  const lexical = filters.keywords.length > 0 ? await findCandidates(deps.db, filters, true) : [];
  if (!deps.embedder) return { candidates: lexical, ranked: false, mode: 'keywords' };
  try {
    const [query] = await startActiveObservation(
      'embed-topic',
      async (obs) => {
        obs.update({ input: topic, model: deps.embedder!.model });
        return deps.embedder!.embed([topic]);
      },
      { asType: 'embedding' },
    );
    const all = await findCandidates(deps.db, filters, false);
    const vectors = await loadEmbeddings(deps.db, all.map((c) => c.id), deps.embedder.model);
    const lexicalIds = new Set(lexical.map((c) => c.id));
    const scored = all
      .map((c) => {
        const v = vectors.get(c.id);
        // A keyword hit counts as a match even without a vector (not embedded yet).
        const score = v ? cosine(query!, v) : 0;
        return { c, score: lexicalIds.has(c.id) ? Math.max(score, SEMANTIC_THRESHOLD) : score };
      })
      .filter((x) => x.score >= SEMANTIC_THRESHOLD)
      .sort((a, b) => b.score - a.score || b.c.t - a.c.t);
    return { candidates: scored.map((x) => x.c), ranked: true, mode: 'semantic' };
  } catch {
    return { candidates: lexical, ranked: false, mode: 'keywords' };
  }
}

/**
 * Accidents the answer step sees: the deadliest half and the most recent half, so "how many died"
 * and "what happened lately" both have their evidence. Candidates arrive newest first.
 */
export function pickContext(candidates: Candidate[], size = CONTEXT_SIZE): Candidate[] {
  if (candidates.length <= size) return candidates;
  const deadliest = [...candidates].sort((a, b) => (b.fatalities ?? -1) - (a.fatalities ?? -1)).slice(0, size / 2);
  const picked = new Map(deadliest.map((c) => [c.id, c]));
  for (const c of candidates) {
    if (picked.size >= size) break;
    picked.set(c.id, c);
  }
  return [...picked.values()].sort((a, b) => b.t - a.t);
}

/**
 * Question -> plan (structured output, with memory) -> database query (retrieval)
 * -> answer grounded on what was retrieved (generation). One Langfuse trace per search.
 */
export function searchAccidents(deps: SearchDeps, question: string, history: MemoryTurn[]): Promise<SearchResponse> {
  return startActiveObservation(
    'accident-search',
    async (root) => {
      root.update({ input: { question, historyTurns: history.length } });
      const today = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);
      const plan = await deps.model.interpret(question, history, today);
      if (plan.intent !== 'search') {
        const out: SearchResponse = { plan, supported: false, total: 0, markers: [], answer: null, citedIds: [] };
        root.update({ output: { supported: false } });
        return out;
      }

      const filters = normalizePlan(plan);
      const { candidates, ranked } = await startActiveObservation(
        'retrieve-accidents',
        async (obs) => {
          obs.update({ input: { filters, topic: plan.topic } });
          const r = await retrieve(deps, filters, plan.topic);
          obs.update({ output: { count: r.candidates.length, mode: r.mode } });
          return r;
        },
        { asType: 'retriever' },
      );

      const context = await loadContext(deps.db, ranked ? candidates.slice(0, CONTEXT_SIZE) : pickContext(candidates));
      let answer: string | null = null;
      let citedIds: number[] = [];
      try {
        const grounded = await deps.model.answer(question, candidates.length, context);
        const known = new Set(context.map((c) => c.id));
        answer = grounded.answer.trim() || null;
        // Grounding check: an id the model made up is dropped, never shown as a citation.
        citedIds = [...new Set(grounded.citedIds)].filter((id) => known.has(id));
      } catch (err) {
        // The markers are still useful without the summary: log and answer without it.
        root.update({ level: 'WARNING', statusMessage: `answer failed: ${err instanceof Error ? err.message : String(err)}` });
      }

      root.update({ output: { total: candidates.length, answer, citedIds } });
      return { plan, supported: true, total: candidates.length, markers: candidates.map(toMarker), answer, citedIds };
    },
    { asType: 'chain' },
  );
}
