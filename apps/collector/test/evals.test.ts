import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { draftItems, evaluate, loadDataset, scoreItem, type DbExport, type EvalItem } from '../src/evals/lib.js';

const item = (title: string, expected: EvalItem['expectedOutput'], source = 'bbc'): EvalItem => ({
  id: title,
  input: { title, source },
  expectedOutput: expected,
  metadata: { validated: true, stored: { location: null, country: null, fatalities: null, aircraft: null, occurredAt: '2026-01-01' } },
});

describe('scoreItem', () => {
  const output = { relevant: true, verdict: 'relevant' as const, locations: ['Austin, Texas'], fatalities: 2, aircraft: undefined };

  it('accepts the place without its region and without accents', () => {
    expect(scoreItem(output, { relevant: true, location: 'Austin', fatalities: 2, aircraft: null }))
      .toEqual({ relevance: 1, location: 1, fatalities: 1, aircraft: 1 });
    expect(scoreItem({ ...output, locations: ['Sao Paulo'] }, { relevant: true, location: 'São Paulo', fatalities: 2, aircraft: null }).location).toBe(1);
  });

  it('skips the fields when the item is not relevant', () => {
    expect(scoreItem(output, { relevant: false, location: null, fatalities: null, aircraft: null }))
      .toEqual({ relevance: 0, location: null, fatalities: null, aircraft: null });
  });
});

describe('evaluate', () => {
  it('computes precision, recall and the failures', () => {
    const r = evaluate([
      item('Small plane crashes near Austin, Texas, killing 2', { relevant: true, location: 'Austin, Texas', fatalities: 2, aircraft: null }),
      item('Philippines says plane crash scene was staged for a movie', { relevant: false, location: null, fatalities: null, aircraft: null }, 'faa'),
      item('Avião desaparece do radar', { relevant: true, location: null, fatalities: null, aircraft: null }),
    ]);
    expect(r.precision).toBe(0.5);
    expect(r.recall).toBe(0.5);
    expect(r.sourcePrecision).toEqual({ bbc: { items: 2, precision: 1 }, faa: { items: 1, precision: 0 } });
    expect(r.failures.map((f) => [f.id.slice(0, 11), f.field])).toEqual([['Philippines', 'relevance'], ['Avião desap', 'relevance']]);
  });
});

describe('draftItems', () => {
  const dump: DbExport = {
    accidents: [1, 2, 3, 4].map((n) => ({ id: String(n), occurred_at: `2026-0${n}-01T00:00:00Z`, location_name: 'X', country: 'BR', aircraft: null, fatalities: n })),
    articles: [1, 2, 3, 4].map((n) => ({ accident_id: String(n), url: `u${n}`, title: `t${n}`, published_at: null, slug: n % 2 ? 'a' : 'b' })),
  };

  it('drafts unvalidated items, skipping the ones already in the dataset', () => {
    const items = draftItems(dump, 3, new Set(['acc-1']));
    expect(items).toHaveLength(3);
    expect(items.map((i) => i.id)).not.toContain('acc-1');
    expect(items.every((i) => !i.metadata.validated && i.expectedOutput.relevant)).toBe(true);
  });
});

describe('the dataset file', () => {
  it('has unique ids and complete expected outputs', () => {
    const ds = loadDataset(fileURLToPath(new URL('../evals/accidents.json', import.meta.url)));
    expect(new Set(ds.items.map((i) => i.id)).size).toBe(ds.items.length);
    for (const i of ds.items) expect(Object.keys(i.expectedOutput).sort()).toEqual(['aircraft', 'fatalities', 'location', 'relevant']);
  });
});
