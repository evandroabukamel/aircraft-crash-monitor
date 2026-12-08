/**
 * Same setup as apps/collector/src/tracing.ts: traces the natural-language search (POST /api/search).
 * Langfuse tracing (OpenTelemetry). Off unless LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY are set:
 * without them, @langfuse/tracing falls back to OpenTelemetry's no-op tracer, so the scanner's
 * observations cost nothing and nothing leaves the process.
 *
 * Works on Node and on Cloudflare Workers (nodejs_compat): a BasicTracerProvider (registered for
 * Langfuse and globally) and an AsyncLocalStorage context manager so nested observations find
 * their parent. Short-lived runs must call `flush()`.
 */
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { context, trace } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { setLangfuseTracerProvider } from '@langfuse/tracing';

export interface TracingEnv {
  LANGFUSE_PUBLIC_KEY?: string;
  LANGFUSE_SECRET_KEY?: string;
  /** e.g. https://cloud.langfuse.com (EU, default), https://us.cloud.langfuse.com or a self-hosted URL. */
  LANGFUSE_BASE_URL?: string;
  /** production | staging | development. Keeps test runs out of production dashboards. */
  LANGFUSE_TRACING_ENVIRONMENT?: string;
  /** Code version shown on every trace, e.g. the commit SHA. */
  LANGFUSE_RELEASE?: string;
}

export interface Tracing {
  enabled: boolean;
  /** Sends the queued spans. Call it before a script exits or a Worker invocation ends. */
  flush(): Promise<void>;
}

const OFF: Tracing = { enabled: false, flush: async () => {} };
let current: (Tracing & { provider: BasicTracerProvider }) | null = null;

export function initTracing(env: TracingEnv, opts: { exportMode?: 'batched' | 'immediate' } = {}): Tracing {
  if (current) return current;
  if (!env.LANGFUSE_PUBLIC_KEY || !env.LANGFUSE_SECRET_KEY) return OFF;

  const processor = new LangfuseSpanProcessor({
    publicKey: env.LANGFUSE_PUBLIC_KEY,
    secretKey: env.LANGFUSE_SECRET_KEY,
    baseUrl: env.LANGFUSE_BASE_URL,
    environment: env.LANGFUSE_TRACING_ENVIRONMENT ?? 'production',
    release: env.LANGFUSE_RELEASE,
    exportMode: opts.exportMode ?? 'batched',
  });
  const provider = new BasicTracerProvider({ spanProcessors: [processor] });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  setLangfuseTracerProvider(provider);
  // Also global: the Langfuse experiment runner only traces (and links scores to items) when an
  // OpenTelemetry provider is registered globally.
  trace.setGlobalTracerProvider(provider);
  current = { enabled: true, provider, flush: () => provider.forceFlush() };
  return current;
}

/** Node entry points: reads the variables from process.env. */
export const initTracingFromProcess = (opts?: { exportMode?: 'batched' | 'immediate' }) =>
  initTracing(process.env as TracingEnv, opts);

/** Flushes and shuts the provider down (end of a script). */
export async function shutdownTracing(): Promise<void> {
  if (!current) return;
  await current.provider.shutdown();
  setLangfuseTracerProvider(null);
  trace.disable();
  current = null;
}
