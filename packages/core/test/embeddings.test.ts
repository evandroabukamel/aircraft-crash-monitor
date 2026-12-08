import { describe, expect, it, vi } from 'vitest';
import { accidentText, cosine, decodeVector, embedderFor, encodeVector, restEmbedder } from '../src/embeddings.js';

describe('embeddings', () => {
  it('stores vectors as base64 float32 and reads them back', () => {
    const v = Float32Array.from([0.5, -1.25, 3e-7, 0]);
    expect(decodeVector(encodeVector(v))).toEqual(v);
  });

  it('measures cosine similarity', () => {
    expect(cosine(Float32Array.from([1, 0]), Float32Array.from([2, 0]))).toBeCloseTo(1);
    expect(cosine(Float32Array.from([1, 0]), Float32Array.from([0, 3]))).toBeCloseTo(0);
    expect(cosine(Float32Array.from([1, 0]), Float32Array.from([1, 0, 0]))).toBe(0);
  });

  it('describes an accident by place, aircraft and titles', () => {
    expect(accidentText({ location: 'Bodø', country: 'NO', aircraft: null, titles: ['Fly styrtet i uvær'] })).toBe(
      'Place: Bodø, NO\nFly styrtet i uvær',
    );
  });

  it('calls the Workers AI REST API and checks the answer shape', async () => {
    const fetchFn = vi.fn(async () => Response.json({ result: { shape: [1, 2], data: [[0.1, 0.2]] }, success: true }));
    const e = restEmbedder('acc', 'tok', fetchFn as unknown as typeof fetch);
    expect(await e.embed(['storm'])).toEqual([Float32Array.from([0.1, 0.2])]);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acc/ai/run/@cf/baai/bge-m3');
    expect(JSON.parse(init.body as string)).toEqual({ text: ['storm'] });
    const bad = restEmbedder('acc', 'tok', (async () => Response.json({ result: {} })) as unknown as typeof fetch);
    await expect(bad.embed(['x'])).rejects.toThrow(/Unexpected embedding response/);
  });

  it('prefers the Worker binding, then REST credentials, else none', () => {
    const AI = { run: vi.fn() };
    expect(embedderFor({ AI, CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_AI_TOKEN: 't' })).toBeDefined();
    expect(embedderFor({ CLOUDFLARE_ACCOUNT_ID: 'a' })).toBeUndefined();
  });
});
