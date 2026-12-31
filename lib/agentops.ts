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
  output?: number;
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
type Context = {
  start: number;
  steps: Step[];
  parent?: string;
  cost: { usd?: number; input?: number; output?: number; rejected?: number };
};
const storage = new AsyncLocalStorage<Context>();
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
  metrics?: Context['cost'],
) {
  try {
    const cfg = config();
    if (!cfg || result.skip) return;
    const attrs = result.attributes || {};
    const cost = metrics?.usd;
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
          (process.env.VERCEL ? 'neon-gte-v1' : '') ||
          'local',
      ),
      execution: result.failed ? 'error' : 'ok',
      decision: label(result.decision),
      reason: result.reason ? label(result.reason) : undefined,
      duration_ms: ms(duration),
      spans,
      attributes: {
        channel: attrs.channel,
        inventory: attrs.inventory,
        language: attrs.language,
        grounded: attrs.grounded,
        cache_hit: attrs.cache_hit,
        evidence_count: attrs.evidence_count,
        rejected_count: attrs.rejected_count ?? metrics?.rejected,
        recovered: attrs.recovered,
        model: process.env.AGENTOPS_MODEL
          ? label(process.env.AGENTOPS_MODEL)
          : undefined,
        prompt_version: process.env.AGENTOPS_PROMPT_VERSION
          ? label(process.env.AGENTOPS_PROMPT_VERSION)
          : undefined,
      },
      usage: {
        cost_usd: cost,
        source: cost === undefined ? 'unknown' : 'estimated',
        output_tokens: result.output ?? metrics?.output,
        input_tokens: metrics?.input,
        price_version:
          cost === undefined
            ? undefined
            : label(process.env.AGENTOPS_PRICE_VERSION || 'app-estimate'),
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
  if (c) c.cost.rejected = n;
}
export function opsCost(usd: number, input?: number, output?: number) {
  const c = storage.getStore();
  if (c && Number.isFinite(usd) && usd >= 0) {
    c.cost.usd = (c.cost.usd || 0) + usd;
    c.cost.input = input;
    c.cost.output = output;
  }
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
  const c: Context = { start: performance.now(), steps: [], cost: {} };
  let result: Result = {
    decision: 'unresolved',
    failed: true,
    reason: 'exception',
  };
  try {
    const value = await storage.run(c, fn);
    try {
      result = summarize(value);
    } catch {
      result = { decision: 'unknown' };
    }
    return value;
  } finally {
    exportTask(
      project,
      op,
      performance.now() - c.start,
      c.steps,
      result,
      c.cost,
    );
  }
}
