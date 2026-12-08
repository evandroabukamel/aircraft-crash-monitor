/** Natural-language search: contracts shared with the API (types only). */
export type { SearchPlan, SearchResponse as SearchResult, SearchTurn } from '@aobtd/core';
import type { SearchResponse, SearchTurn } from '@aobtd/core';

/** How many earlier turns the site sends as memory; the API replays at most this many too. */
export const MEMORY_TURNS = 4;

/** One question and what came back. */
export interface SearchExchange {
  question: string;
  result: SearchResponse;
}

/** Memory for the next question: the last turns that produced a plan, oldest first. */
export const memoryOf = (exchanges: SearchExchange[]): SearchTurn[] =>
  exchanges
    .filter((e) => e.result.supported)
    .slice(-MEMORY_TURNS)
    .map((e) => ({ question: e.question, plan: e.result.plan }));
