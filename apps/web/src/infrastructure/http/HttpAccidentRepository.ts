import type { AccidentRepository } from '../../application/ports/AccidentRepository';
import type { AccidentDetail, AccidentMarkers, AccidentStats, CollectionStatus } from '../../domain/accident';
import type { Filter } from '../../domain/filter';
import type { SearchResult } from '../../domain/search';
import { fetchJson, postJson, type HttpGet, type HttpPost } from './httpClient';

export function markersPath(f: Filter): string {
  if (f.kind === '24h') return '/api/accidents?period=24h';
  const q = new URLSearchParams({ period: 'month', year: String(f.year) });
  if (f.month) q.set('month', String(f.month));
  return `/api/accidents?${q}`;
}

/**
 * Repository implementation over the HTTP API (`apps/api`). `baseUrl` is the API origin;
 * empty means the site's own origin.
 */
export function createHttpAccidentRepository(
  baseUrl = '',
  fetchFrom: HttpGet = fetchJson,
  postTo: HttpPost = postJson,
): AccidentRepository {
  const get: HttpGet = (path, signal) => fetchFrom(baseUrl + path, signal);
  return {
    listMarkers: (filter, signal) => get<AccidentMarkers>(markersPath(filter), signal),
    getStats: (year, signal) => get<AccidentStats>(`/api/stats?year=${year}`, signal),
    getAccident: (id, signal) => get<AccidentDetail>(`/api/accidents/${id}`, signal),
    getStatus: (signal) => get<CollectionStatus>('/api/status', signal),
    search: (question, history, signal) => postTo<SearchResult>(`${baseUrl}/api/search`, { question, history }, signal),
  };
}
