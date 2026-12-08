import { createPool, encodeVector, migrate, type Db, type Embedder, type SearchPlan } from '@aobtd/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { embedPending } from '../../collector/src/embeddings.js';
import type { SearchModel } from '../src/search/model.js';
import { searchAccidents } from '../src/search/service.js';

const url = process.env.TEST_DATABASE_URL;

const EMPTY: SearchPlan = {
  intent: 'search', area: null, country: null, dateFrom: null, dateTo: null,
  aircraft: [], minFatalities: null, topic: null, keywords: [],
};
const modelWith = (plan: Partial<SearchPlan>): SearchModel => ({
  interpret: async () => ({ ...EMPTY, ...plan }),
  answer: async (_q, _total, accidents) => ({ answer: `${accidents.length} found`, citedIds: accidents.map((a) => a.id) }),
});
const ids = (markers: number[][]) => markers.map((m) => m[0]).sort();

describe.skipIf(!url)('search against the database', () => {
  let db: Db;

  beforeAll(async () => {
    db = createPool(url);
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
    await migrate(db, () => {});
    await db.query(
      `INSERT INTO accidents (occurred_at, location_name, country, lat, lng, fatalities, aircraft) VALUES
        ('2025-03-10', 'Belo Horizonte', 'BR', -19.92, -43.94, 2, 'Cessna 172'),
        ('2025-08-01', 'Juiz de Fora', 'BR', -21.76, -43.35, 0, NULL),
        ('2024-05-05', 'Uberlândia', 'BR', -18.92, -48.28, 4, NULL),
        ('2025-02-02', 'São Paulo', 'BR', -23.55, -46.63, 1, NULL),
        ('2025-06-06', 'Suva', 'FJ', -18.14, 178.44, 0, NULL)`,
    );
    const src = `(SELECT id FROM sources WHERE slug = 'reuters')`;
    await db.query(
      `INSERT INTO articles (accident_id, source_id, url, title, published_at) VALUES
        (1, ${src}, 'https://e.com/1', 'Avião cai em BH durante tempestade', now()),
        (2, ${src}, 'https://e.com/2', 'Helicóptero faz pouso forçado em Juiz de Fora', now()),
        (3, ${src}, 'https://e.com/3', 'Queda de avião em Uberlândia', now()),
        (4, ${src}, 'https://e.com/4', '50% of 100_% test title', now()),
        (5, ${src}, 'https://e.com/5', 'Plane crash in Fiji', now())`,
    );
  });
  afterAll(async () => {
    await db?.end();
  });

  it('filters by box, country and period', async () => {
    const minas = { name: 'Minas Gerais', south: -22.92, west: -51.05, north: -14.23, east: -39.86 };
    const res = await searchAccidents({ db, model: modelWith({ area: minas, country: 'BR', dateFrom: '2025-01-01', dateTo: '2026-01-01' }) }, 'q', []);
    expect(ids(res.markers)).toEqual([1, 2]);
    expect(res.citedIds.sort()).toEqual([1, 2]);
  });

  it('crosses the antimeridian, and matches aircraft on the column or the titles', async () => {
    const fiji = { name: 'Fiji', south: -21, west: 176, north: -12, east: -178 };
    expect(ids((await searchAccidents({ db, model: modelWith({ area: fiji }) }, 'q', [])).markers)).toEqual([5]);
    const heli = await searchAccidents({ db, model: modelWith({ aircraft: ['helicóptero', 'cessna'] }) }, 'q', []);
    expect(ids(heli.markers)).toEqual([1, 2]);
  });

  it('treats LIKE wildcards in terms literally, and filters by deaths', async () => {
    expect(ids((await searchAccidents({ db, model: modelWith({ topic: 'x', keywords: ['100_%'] }) }, 'q', [])).markers)).toEqual([4]);
    expect(ids((await searchAccidents({ db, model: modelWith({ minFatalities: 2 }) }, 'q', [])).markers)).toEqual([1, 3]);
  });

  it('embeds pending accidents and ranks them by similarity to the topic', async () => {
    // Fake model: "storm" texts point one way, everything else another.
    const embedder: Embedder = {
      model: 'fake',
      embed: async (texts) => texts.map((t) => Float32Array.from(/tempestade|storm|bad weather/i.test(t) ? [1, 0] : [0, 1])),
    };
    expect(await embedPending(db, embedder, 3)).toEqual({ embedded: 3, remaining: true });
    expect(await embedPending(db, embedder, 10)).toEqual({ embedded: 2, remaining: false });
    expect((await embedPending(db, embedder, 10)).embedded).toBe(0);
    // A new article bumps updated_at: that accident is embedded again.
    await db.query(`UPDATE accidents SET updated_at = now() + interval '1 second' WHERE id = 3`);
    expect((await embedPending(db, embedder, 10)).embedded).toBe(1);
    const stored = await db.query<{ vector: string }>('SELECT vector FROM accident_embeddings WHERE accident_id = 1');
    expect(stored.rows[0]!.vector).toBe(encodeVector(Float32Array.from([1, 0])));

    const res = await searchAccidents({ db, model: modelWith({ topic: 'bad weather', keywords: ['zzz'] }), embedder }, 'q', []);
    expect(ids(res.markers)).toEqual([1]);
  });
});
