import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { SearchPlanSchema, type SearchPlan } from './plan.js';

/**
 * Conversation memory for follow-up questions ("e no ano anterior?", "só os fatais").
 *
 * The API keeps no state: the site holds the conversation and sends it back with each question.
 * What it sends is not the transcript but, for each earlier turn, the question and the plan the
 * interpreter produced. The plan is a compact, structured summary of everything the turn settled
 * (place, period, aircraft...), so a follow-up only needs it to inherit or change filters.
 *
 * Memory is managed by a sliding window: only the last MAX_TURNS turns are replayed, each question
 * capped at MAX_QUESTION characters. The latest plan always carries the current state, so older
 * turns can be dropped without losing what the next question builds on. Token use per request
 * stays bounded (about 150 tokens per turn) however long the conversation gets.
 */
export const MAX_TURNS = 4;
export const MAX_QUESTION = 300;

export const MemoryTurnSchema = z.strictObject({
  question: z.string().min(1).max(MAX_QUESTION),
  plan: SearchPlanSchema,
});
export type MemoryTurn = z.infer<typeof MemoryTurnSchema>;

/** Accepts more turns than it keeps: an older site version may send a longer history. */
export const HistorySchema = z.array(MemoryTurnSchema).max(20);

/** The turns that are replayed to the model: the most recent ones, oldest first. */
export const windowed = (history: MemoryTurn[]): MemoryTurn[] => history.slice(-MAX_TURNS);

/**
 * Replays the window as alternating user/assistant messages: each assistant turn is the JSON plan
 * it answered with, which is exactly the format the model must produce for the new question.
 */
export function memoryMessages(history: MemoryTurn[]): Anthropic.Beta.BetaMessageParam[] {
  return windowed(history).flatMap((turn): Anthropic.Beta.BetaMessageParam[] => [
    { role: 'user', content: turn.question },
    { role: 'assistant', content: JSON.stringify(stablePlan(turn.plan)) },
  ]);
}

/** Same key order on every request, so the replayed turns stay byte-identical (prompt cache hits). */
function stablePlan(plan: SearchPlan): SearchPlan {
  return {
    intent: plan.intent,
    area: plan.area && { name: plan.area.name, south: plan.area.south, west: plan.area.west, north: plan.area.north, east: plan.area.east },
    country: plan.country,
    dateFrom: plan.dateFrom,
    dateTo: plan.dateTo,
    aircraft: plan.aircraft,
    minFatalities: plan.minFatalities,
    topic: plan.topic,
    keywords: plan.keywords,
  };
}
