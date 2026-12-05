import { readFileSync } from 'node:fs';
import type { Db, SourceRow } from '@aobtd/core';
import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { setLangfuseTracerProvider } from '@langfuse/tracing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyzeItem } from '../src/extract.js';
import { scanSource } from '../src/scanner.js';
import { initTracing } from '../src/tracing.js';

const rss = readFileSync(new URL('./fixtures/feed.rss.xml', import.meta.url), 'utf8');
const source = { id: 1, slug: 'bbc', parser: 'rss', scan_slot: 2, feed_url: 'https://example.org/feed', etag: null, last_modified: null } as unknown as SourceRow;

/** Answers only what scanSource asks before saving: no article gets located, so nothing is stored. */
const fakeDb = { query: async (sql: string) => ({ rows: sql.includes('RETURNING id') ? [{ id: 1 }] : [], rowCount: 1 }) } as unknown as Db;

describe('analyzeItem', () => {
  it('keeps a crash and extracts its fields', () => {
    expect(analyzeItem({ title: 'Small plane crashes near Austin, Texas, killing 2 - Reuters' })).toEqual({
      relevant: true, verdict: 'relevant', locations: ['Austin, Texas'], fatalities: 2, aircraft: undefined,
    });
  });

  it('says why an item was dropped', () => {
    expect(analyzeItem({ title: 'Drone crashes into stadium in Austin' }).verdict).toBe('off_topic');
    expect(analyzeItem({ title: 'Election results in Ohio' }).verdict).toBe('not_aircraft_crash');
    expect(analyzeItem({ title: 'Helicopter crash in 2024 killed 3', publishedAt: new Date('2026-03-01') }).verdict).toBe('earlier_year');
  });
});

describe('tracing', () => {
  const exporter = new InMemorySpanExporter();
  // The real Langfuse processor (it applies the propagated trace attributes), exporting in memory.
  const processor = new LangfuseSpanProcessor({ exporter, exportMode: 'immediate', publicKey: 'pk-lf-test', secretKey: 'sk-lf-test', mediaUploadEnabled: false });
  const provider = new BasicTracerProvider({ spanProcessors: [processor] });

  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    setLangfuseTracerProvider(provider);
  });
  afterAll(() => {
    setLangfuseTracerProvider(null);
    context.disable();
  });

  it('is off without keys', () => {
    expect(initTracing({}).enabled).toBe(false);
  });

  it('records one trace per source scan, with each article nested under it', async () => {
    const fetchFn = (async () => new Response(rss)) as typeof fetch;
    const geocoder = { geocode: async () => null };
    const now = () => new Date('2026-11-05T15:00:00Z');
    await scanSource({ db: fakeDb, geocoder, fetchFn, now }, source, { trigger: 'scheduled', sessionId: 'scheduled-test' });

    const spans = exporter.getFinishedSpans();
    const root = spans.find((s) => s.name === 'scan-source')!;
    expect(root.attributes['langfuse.trace.name']).toBe('scan-source');
    expect(root.attributes['session.id']).toBe('scheduled-test');
    expect(root.attributes['langfuse.trace.tags']).toEqual(['collector', 'scheduled']);
    expect(root.attributes['langfuse.observation.output']).toContain('3 relevant');

    const children = spans.filter((s) => s.parentSpanContext?.spanId === root.spanContext().spanId);
    expect(children.map((s) => s.name)).toEqual(['fetch-feed', ...Array(5).fill('analyze-article')]);
    expect(children[0]!.attributes['langfuse.observation.type']).toBe('retriever');

    const geocodes = spans.filter((s) => s.name === 'geocode-location');
    expect(geocodes).toHaveLength(3);
    expect(geocodes.every((g) => g.attributes['langfuse.observation.type'] === 'tool')).toBe(true);
  });
});

describe('initTracing with keys', () => {
  it('registers the provider globally, which the Langfuse experiment runner requires', async () => {
    const { trace, ProxyTracerProvider } = await import('@opentelemetry/api');
    const { shutdownTracing } = await import('../src/tracing.js');
    expect(initTracing({ LANGFUSE_PUBLIC_KEY: 'pk-lf-test', LANGFUSE_SECRET_KEY: 'sk-lf-test', LANGFUSE_BASE_URL: 'http://127.0.0.1:9' }).enabled).toBe(true);
    const global = trace.getTracerProvider();
    const delegate = global instanceof ProxyTracerProvider ? global.getDelegate() : global;
    expect(delegate.constructor.name).not.toBe('NoopTracerProvider');
    await shutdownTracing();
  });
});
