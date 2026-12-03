import { Worker } from 'node:worker_threads';
import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

// A projection emits the evidence itself. A separate boolean predicate can match a
// reply but accidentally send an unrelated item from the same page.
function project(filter: string, value: unknown, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const worker = new Worker(new URL('./projection.mjs', import.meta.url), { workerData: { filter, value }, execArgv: [] });
  return new Promise<string>((resolve, reject) => {
    const abort = () => worker.postMessage('abort');
    signal.addEventListener('abort', abort, { once: true });
    worker.once('message', ({ error, hit }: { error?: string; hit: string }) =>
      error !== undefined ? reject(new Error(error)) : resolve(hit));
    worker.once('error', reject);
    worker.once('exit', () => {
      signal.removeEventListener('abort', abort);
      reject(new Error('Watch projection exited without a result'));
    });
  });
}

const seconds = Type.Integer({ minimum: 1, maximum: 2147483 });
const idSchema = Type.Integer({ minimum: 1 });
const reply = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });
const clip = (s: string) => (s.length <= 8192 ? s : s.slice(0, 8192) + '… [truncated]');
type Watch = {
  id: number;
  tool: string;
  intervalSeconds: number;
  startedAt: number;
  ctx: ExtensionToolContext;
  ctrl: AbortController;
  timer?: NodeJS.Timeout;
  deadline?: NodeJS.Timeout;
  notice?: string;
};

export interface WatchStatusV1 {
  sessionId: string;
  active: number;
  watches: { id: number; tool: string; ready: boolean; intervalSeconds: number; startedAt: number }[];
}

export default function watchExtension(pi: ExtensionAPI & { setCacheWarmingPending?(pending: boolean): void }) {
  const watches = new Map<number, Watch>();
  let next = 1;
  let delivery: NodeJS.Timeout | undefined;

  let sessionId: string;
  const list = () =>
    Array.from(watches.values(), ({ id, tool, notice, intervalSeconds, startedAt }) => ({
      id,
      tool,
      ready: notice !== undefined,
      intervalSeconds,
      startedAt,
    }));
  function snapshot(): WatchStatusV1 {
    const entries = list();
    return { sessionId, active: entries.filter((w) => !w.ready).length, watches: entries };
  }
  function changed() {
    // A bare SDK dispose can invalidate pi.events without a shutdown event.
    try {
      const status = snapshot();
      pi.setCacheWarmingPending?.(status.active !== 0);
      pi.events.emit('pi-watch:status:changed:v1', status);
    } catch {
      clear();
    }
  }
  pi.on('session_start', (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId();
  });
  pi.events.on('pi-watch:status:request:v1', (data) => {
    const request = data as { sessionId?: string; respond?: (status: WatchStatusV1) => void } | undefined;
    if (sessionId && request?.sessionId === sessionId && typeof request.respond === 'function')
      request.respond(snapshot());
  });

  function stop(w: Watch) {
    clearTimeout(w.timer);
    clearTimeout(w.deadline);
    w.ctrl.abort();
  }
  function flush() {
    delivery = undefined;
    const ready = [...watches.values()].filter((w) => w.notice !== undefined);
    if (!ready.length) return;
    // Submit one wake from idle. A follow-up submitted during the last moments
    // of an active run can otherwise miss the agent loop's final queue check.
    let idle: boolean;
    try {
      idle = ready[0].ctx.isIdle();
    } catch {
      // Bare SDK dispose invalidates the owner without a shutdown event.
      clear();
      return;
    }
    if (!idle) {
      delivery = setTimeout(flush, 250).unref();
      return;
    }
    for (const w of ready) watches.delete(w.id);
    changed();
    pi.sendMessage(
      { customType: 'watch', display: true, content: ready.map((w) => w.notice).join('\n') },
      { triggerTurn: true, deliverAs: 'followUp' },
    );
  }
  function finish(w: Watch, status: string, evidence = '') {
    if (w.ctrl.signal.aborted) return;
    w.notice = `Watch ${w.id} (${w.tool}): ${status}${evidence ? '\n' + clip(evidence) : ''}`;
    stop(w);
    delivery ??= setTimeout(flush, 0).unref();
    changed();
  }
  function clear() {
    for (const w of watches.values()) stop(w);
    watches.clear();
    clearTimeout(delivery);
    delivery = undefined;
  }
  function reset() {
    if (!watches.size) return;
    clear();
    changed();
  }
  pi.on('cache_warming_decision', () => {
    for (const w of watches.values()) if (w.notice === undefined) return { action: 'warm' };
  });
  pi.on('session_shutdown', reset);
  pi.on('session_tree', reset);

  pi.registerTool({
    name: 'watch',
    label: 'Watch',
    promptSnippet: 'Poll a tool in the background and wake the session with matching evidence.',
    promptGuidelines: [
      'Use watch when you expect a result within a short, predictable window, such as a CI run. For an open-ended wait, such as waiting for someone to review a merge request, use watch only if the user explicitly asks you to monitor it.',
      'Watch the tool that checks for the result, not the one that starts the work. For example, send a message once, then watch the tool that reads replies.',
    ],
    description:
      'Repeat a callable Pi tool in the background. Return a watch ID immediately. A jq filter selects evidence: emit the value to wake once, or empty/null to wait (false IS a match). Input is the tool’s structuredContent if present (for native MCP: the CallToolResult), otherwise its joined text. No overlapping checks. Default interval: 60 seconds. Errors and optional timeout wake once. Session-local.',
    parameters: Type.Object({
      tool: Type.String({ minLength: 1 }),
      args: Type.Object({}, { additionalProperties: true }),
      filter: Type.String({ minLength: 1 }),
      intervalSeconds: Type.Optional(seconds),
      timeoutSeconds: Type.Optional(seconds),
    }),
    outputSchema: Type.Object({ id: idSchema }),
    reachesTools: (input) => (typeof input.tool === 'string' ? [input.tool] : []),
    async execute(_id, p, signal, _update, ctx) {
      signal?.throwIfAborted();
      const names = ctx.tools.map((t) => t.name);
      const alias = (name: string) => name.replace(/^[0-9]|[^a-zA-Z0-9_$]/gu, '_');
      let matches = names.includes(p.tool) ? [p.tool] : names.filter((n) => alias(n) === p.tool);
      if (!matches.length) {
        const folded = p.tool.toLowerCase();
        matches = names.filter((n) => n.toLowerCase() === folded || alias(n).toLowerCase() === folded);
      }
      if (!matches.length) throw new Error(`Not callable: ${p.tool}`);
      if (matches.length > 1) throw new Error(`Use an exact tool name: ${matches.join(', ')}`);
      const w: Watch = {
        id: next++,
        tool: matches[0],
        intervalSeconds: p.intervalSeconds ?? 60,
        startedAt: Date.now(),
        ctx,
        ctrl: new AbortController(),
      };
      const check = async () => {
        try {
          const { result, isError } = await ctx.executeTool(w.tool, p.args, { signal: w.ctrl.signal });
          if (w.ctrl.signal.aborted) return;
          const text = () => result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
          if (isError) return finish(w, 'tool error', text());
          const data = result.structuredContent !== undefined ? result.structuredContent : text();
          const hit = await project(p.filter, data, w.ctrl.signal);
          if (w.ctrl.signal.aborted) return;
          if (hit) finish(w, 'matched', hit);
          else w.timer = setTimeout(check, w.intervalSeconds * 1000).unref();
        } catch (e) {
          finish(w, 'error', e instanceof Error ? e.message : String(e));
        }
      };
      watches.set(w.id, w);
      w.timer = setTimeout(check, 0).unref();
      if (p.timeoutSeconds)
        w.deadline = setTimeout(() => finish(w, 'timed out'), p.timeoutSeconds * 1000).unref();
      changed();
      return { ...reply(`Watch ${w.id} armed.`), structuredContent: { id: w.id } };
    },
  });
  pi.registerTool({
    name: 'watch_list',
    label: 'List watches',
    promptSnippet: 'List active watches in this session.',
    description: 'List active watches in this session.',
    parameters: Type.Object({}),
    outputSchema: Type.Object({
      watches: Type.Array(Type.Object({ id: idSchema, tool: Type.String(), ready: Type.Boolean() })),
    }),
    async execute() {
      const list = [...watches.values()].map((w) => ({
        id: w.id,
        tool: w.tool,
        ready: w.notice !== undefined,
      }));
      return { ...reply(JSON.stringify(list)), structuredContent: { watches: list } };
    },
  });
  pi.registerTool({
    name: 'watch_cancel',
    label: 'Cancel watch',
    promptSnippet: 'Stop a watch by ID before it wakes the session.',
    description: 'Cancel a watch and suppress any unsent wake.',
    parameters: Type.Object({ id: idSchema }),
    async execute(_id, { id }) {
      const w = watches.get(id);
      if (!w) return reply(`No active watch ${id}.`);
      watches.delete(id);
      stop(w);
      changed();
      return reply(`Cancelled watch ${id}.`);
    },
  });
}
