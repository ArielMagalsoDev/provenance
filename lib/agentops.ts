// Server only. No message, response, customer identifier or exception text is exported.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { after } from 'next/server';
type Data = {
  channel?: string;
  inventory?: string;
  cache_hit?: boolean;
  grounded?: boolean;
  evidence_count?: number;
  rejected_count?: number;
  language?: string;
  recovered?: boolean;
};
type Result = {
  decision: string;
  reason?: string;
  attributes?: Data;
  ref?: string;
  failed?: boolean;
  skip?: boolean;
  timing?: Record<string, number | undefined>;
};
type Step = {
  name: string;
  span_id: string;
  parent_span_id?: string;
  offset_ms: number;
  duration_ms: number;
  status: string;
};
type Totals = {
  calls: number;
  measured: number;
  priced: number;
  input: number;
  cached: number;
  output: number;
  usd: number;
  models: Set<string>;
  rejected?: number;
};
export type Traffic = 'customer' | 'demo' | 'check' | 'unknown';
const kinds = ['customer', 'demo', 'check', 'unknown'];
// USD per million tokens (input, cached input, output). Costs derived from these are
// estimates: they exclude embeddings and billing adjustments. A model missing here has
// no known cost.
const PRICE_VERSION = 'openai-2026-12';
const PRICES: Record<string, [number, number, number]> = {
  'gpt-4.1-mini': [0.4, 0.1, 1.6],
  'gpt-5-mini': [0.25, 0.025, 2],
  'gpt-5.4-mini': [0.75, 0.075, 4.5],
};
type Context = {
  start: number;
  steps: Step[];
  parent?: string;
  totals: Totals;
};
const storage = new AsyncLocalStorage<Context>();
const trafficStore = new AsyncLocalStorage<Traffic>();
const id = () => randomUUID().replace(/-/g, '');
const label = (s?: string) =>
  s && /^[a-zA-Z0-9_.-]{1,48}$/.test(s) ? s : 'unknown';
const ms = (x: number) => Math.max(0, Math.round(x));
function config() {
  const { AGENTOPS_ENABLED, AGENTOPS_ENDPOINT, AGENTOPS_WRITE_KEY } =
    process.env;
  if (AGENTOPS_ENABLED !== 'true' || !AGENTOPS_ENDPOINT || !AGENTOPS_WRITE_KEY)
    return;
  try {
    const url = new URL(AGENTOPS_ENDPOINT);
    if (
      url.protocol !== 'https:' &&
      !(
        url.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      )
    )
      return;
    return { url, key: AGENTOPS_WRITE_KEY };
  } catch {
    return;
  }
}
/** Reduce an error to one label. Its text is inspected here and never exported. */
export function opsCause(error: unknown): string {
  let e = error as Record<string, unknown> | undefined;
  for (let depth = 0; e && typeof e === 'object' && depth < 5; depth++) {
    const found = causeOf(e);
    if (found !== 'unknown') return found;
    e = e.cause as Record<string, unknown> | undefined;
  }
  return 'unknown';
}
function causeOf(e: Record<string, unknown>): string {
  if (e.name === 'DatabaseFailure') return e.unavailable ? 'database_unavailable' : 'database_error';
  const name = String(e.name || '');
  const code = String(e.code || '');
  const text = String(e.message || '').slice(0, 2000);
  // Applications often keep only the status, as in "request failed (429)".
  const status =
    Number(e.status) || Number(/\((\d{3})\)/.exec(text)?.[1]) || 0;
  if (/insufficient_quota/.test(code + text)) return 'credit_exhausted';
  if (/spend cap|daily budget/i.test(text)) return 'spend_cap';
  if (status === 401 || status === 403 || /Missing \w*API_KEY/.test(text))
    return 'auth_failed';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'provider_error';
  if (status >= 400) return 'bad_request';
  if (/Timeout/.test(name) || code === 'ETIMEDOUT') return 'provider_timeout';
  // Postgres: connection, resource and shutdown classes.
  if (/^(08|53|57P)\w+$/.test(code) || /database connection/i.test(text))
    return 'database_unavailable';
  if (/^(ECONNREFUSED|ECONNRESET|ENOTFOUND|UND_ERR_\w+)$/.test(code))
    return 'provider_error';
  if (/provider unavailable/i.test(text)) return 'provider_error';
  if (
    ['ZodError', 'SyntaxError'].includes(name) ||
    /invalid structured response|did not complete/i.test(text)
  )
    return 'bad_output';
  if (['TypeError', 'ReferenceError', 'RangeError'].includes(name))
    return 'code_error';
  return 'unknown';
}
const flights = new Set<Promise<void>>();
export async function flushOps() {
  await Promise.allSettled([...flights]);
}
function exportTask(
  project: string,
  op: string,
  duration: number,
  steps: Step[],
  result: Result,
  totals?: Totals,
) {
  try {
    const cfg = config();
    if (!cfg || result.skip) return;
    const attrs = result.attributes || {};
    // Report totals only when every call was measured. A partial sum would mislead.
    const measured =
      totals && totals.calls > 0 && totals.measured === totals.calls;
    const priced = measured && totals.priced === totals.calls;
    const models = totals ? [...totals.models] : [];
    // An operator probe overrides whatever the application says about its input.
    const forced = process.env.AGENTOPS_TRAFFIC;
    const spans = steps.slice(0, 96);
    let start = 0;
    for (const [name, value] of Object.entries(result.timing || {})) {
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        spans.length === 96
      )
        continue;
      spans.push({
        span_id: id().slice(0, 16),
        name: label(name),
        offset_ms: start,
        duration_ms: ms(value),
        status: 'ok',
      });
      start += ms(value);
    }
    const event = {
      event_id: randomUUID(),
      trace_id: id(),
      operation: project + '.' + label(op),
      workflow_ref: result.ref
        ? createHmac('sha256', cfg.key)
            .update(result.ref)
            .digest('hex')
            .slice(0, 32)
        : undefined,
      occurred_at: new Date().toISOString(),
      release: label(
        process.env.AGENTOPS_RELEASE ||
          process.env.VERCEL_GIT_COMMIT_SHA ||
          // Set for CLI deployments, which have no commit.
          process.env.VERCEL_DEPLOYMENT_ID ||
          'local',
      ),
      execution: result.failed ? 'error' : 'ok',
      decision: label(result.decision),
      reason: result.reason ? label(result.reason) : undefined,
      traffic:
        forced && kinds.includes(forced)
          ? forced
          : trafficStore.getStore() || 'unknown',
      duration_ms: ms(duration),
      spans,
      attributes: {
        channel: attrs.channel,
        inventory: attrs.inventory,
        language: attrs.language,
        grounded: attrs.grounded,
        cache_hit: attrs.cache_hit,
        evidence_count: attrs.evidence_count,
        rejected_count: attrs.rejected_count ?? totals?.rejected,
        recovered: attrs.recovered,
        model:
          models.length > 1 ? 'multiple' : models.length ? models[0] : undefined,
        prompt_version: process.env.AGENTOPS_PROMPT_VERSION
          ? label(process.env.AGENTOPS_PROMPT_VERSION)
          : undefined,
      },
      usage: {
        source: priced ? 'estimated' : measured ? 'reported' : 'unknown',
        input_tokens: measured ? totals.input : undefined,
        cached_tokens: measured ? totals.cached : undefined,
        output_tokens: measured ? totals.output : undefined,
        cost_usd: priced ? Number(totals.usd.toFixed(8)) : undefined,
        price_version: priced ? PRICE_VERSION : undefined,
      },
    };
    const body = JSON.stringify([event]);
    const send = async () => {
      let saved = '';
      const dir = process.env.AGENTOPS_QUEUE;
      if (dir) {
        try {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          const file = join(dir, event.event_id + '.json');
          const signature = createHmac('sha256', cfg.key)
            .update(body)
            .digest('hex');
          await writeFile(file + '.tmp', JSON.stringify({ body, signature }), {
            mode: 0o600,
            flag: 'wx',
          });
          await rename(file + '.tmp', file);
          saved = file;
        } catch {}
      }
      for (let i = 0; i < 3; i++) {
        try {
          const r = await fetch(cfg.url, {
            method: 'POST',
            cache: 'no-store',
            redirect: 'error',
            headers: {
              Authorization: 'Bearer ' + cfg.key,
              'Content-Type': 'application/json',
            },
            body,
            signal: AbortSignal.timeout(1800),
          });
          if (r.ok && saved) {
            const reply = await r.json();
            if (['accepted', 'duplicate'].includes(reply.results?.[0]))
              await unlink(saved).catch(() => {});
          }
          if (r.status < 500 && r.status !== 429) return;
          if (r.status === 429 && Number(r.headers.get('retry-after')) > 1)
            return;
        } catch {}
        if (i < 2)
          await new Promise((resolve) =>
            setTimeout(resolve, 150 * 2 ** i + Math.random() * 80),
          );
      }
    };
    const launch = () => {
      if (flights.size >= 64) return Promise.resolve();
      const job = send().catch(() => {});
      flights.add(job);
      return job.finally(() => flights.delete(job));
    };
    try {
      after(launch);
    } catch {
      void launch();
    }
  } catch {
    /* Telemetry cannot change the business outcome. */
  }
}
export function opsRecord(
  project: string,
  op: string,
  duration: number,
  result: Result,
) {
  exportTask(project, op, duration, [], result);
}
export function opsRejected(n: number) {
  const c = storage.getStore();
  if (c) c.totals.rejected = n;
}
/** Label every task started inside `fn`. Only pass a kind the caller can prove. */
export function opsTraffic<T>(kind: Traffic, fn: () => T): T {
  return trafficStore.run(kind, fn);
}
/** Add one provider call. Missing token counts make the task total unknown. */
export function opsUsage(
  model: string,
  usage?: { input?: number; cached?: number; output?: number },
) {
  const t = storage.getStore()?.totals;
  if (!t) return;
  t.calls++;
  t.models.add(label(model));
  const { input, output, cached = 0 } = usage || {};
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output)) return;
  t.measured++;
  t.input += input!;
  t.cached += cached;
  t.output += output!;
  const price = PRICES[model];
  if (!price) return;
  t.priced++;
  t.usd +=
    ((input! - cached) * price[0] + cached * price[1] + output! * price[2]) /
    1e6;
}
export async function opsStep<T>(
  name: string,
  fn: () => Promise<T>,
): Promise<T> {
  const c = storage.getStore();
  if (!c || c.steps.length >= 96) return fn();
  const start = performance.now();
  const span = {
    name: label(name),
    span_id: id().slice(0, 16),
    parent_span_id: c.parent,
    offset_ms: ms(start - c.start),
    duration_ms: 0,
    status: 'ok',
  };
  c.steps.push(span);
  try {
    return await storage.run({ ...c, parent: span.span_id }, fn);
  } catch (e) {
    span.status = 'error';
    throw e;
  } finally {
    span.duration_ms = ms(performance.now() - start);
  }
}
export async function opsTrace<T>(
  project: string,
  op: string,
  fn: () => Promise<T>,
  summarize: (value: T) => Result,
): Promise<T> {
  if (!config()) return fn();
  const c: Context = {
    start: performance.now(),
    steps: [],
    totals: {
      calls: 0,
      measured: 0,
      priced: 0,
      input: 0,
      cached: 0,
      output: 0,
      usd: 0,
      models: new Set(),
    },
  };
  let result: Result = {
    decision: 'unresolved',
    failed: true,
    reason: 'unknown',
  };
  try {
    const value = await storage.run(c, fn);
    try {
      result = summarize(value);
    } catch {
      result = { decision: 'unknown' };
    }
    return value;
  } catch (e) {
    try {
      result.reason = opsCause(e);
    } catch {}
    throw e;
  } finally {
    exportTask(
      project,
      op,
      performance.now() - c.start,
      c.steps,
      result,
      c.totals,
    );
  }
}
