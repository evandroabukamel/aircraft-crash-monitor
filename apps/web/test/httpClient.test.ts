import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchJson, HttpError, postJson } from '../src/infrastructure/http/httpClient';

afterEach(() => vi.unstubAllGlobals());

describe('httpClient', () => {
  it('posts JSON and reads JSON back', async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: 1 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await postJson('/api/search', { question: 'q' })).toEqual({ ok: 1 });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe('POST');
    expect(init.body).toBe('{"question":"q"}');
  });

  it('throws an HttpError that carries the status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 429 })));
    await expect(postJson('/api/search', {})).rejects.toMatchObject({ status: 429 });
    await expect(fetchJson('/api/status')).rejects.toBeInstanceOf(HttpError);
  });
});
