import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import extension from '../watch.ts';
import { createEventBus } from '@earendil-works/pi-coding-agent';

const text = (s) => ({ isError: false, result: { content: [{ type: 'text', text: s }] } });
async function until(f) {
  const end = Date.now() + 4000;
  while (!f()) {
    assert.ok(Date.now() < end, 'timed out');
    await delay(10);
  }
}
function fixture(t, executeTool, names = ['source']) {
  const tools = {},
    events = {},
    messages = [];
  let idle = true, pending = false;
  const ctx = { tools: names.map((name) => ({ name })), isIdle: () => idle, executeTool };
  const bus = createEventBus();
  extension({
    events: bus,
    setCacheWarmingPending: (value) => { pending = value; },
    registerTool: (def) => {
      tools[def.name] = def;
    },
    on: (name, fn) => {
      events[name] = fn;
    },
    sendMessage: (msg, opts) => {
      assert.equal(opts.triggerTurn, true);
      messages.push(msg.content);
    },
  });
  events.session_start({}, { sessionManager: { getSessionId: () => 'fixture' } });
  t.after(() => events.session_shutdown());
  const call = async (tool, args = {}) =>
    (await tools[tool].execute('fixture', args, undefined, undefined, ctx)).content[0].text;
  return {
    bus,
    events,
    messages,
    call,
    pending: () => pending,
    busy: () => {
      idle = false;
    },
    settle: () => {
      idle = true;
      events.agent_settled?.({}, ctx);
    },
    start: (p = {}) => call('watch', { tool: 'source', args: {}, filter: '.', intervalSeconds: 1, ...p }),
  };
}

test('immediate check, projected evidence and no unrelated MCP results', async (t) => {
  const f = fixture(t, async () => ({
    isError: false,
    result: {
      content: [],
      structuredContent: {
        structuredContent: {
          messages: [
            { a: 'other', v: 'WRONG' },
            { a: 'alex', v: 'RIGHT' },
          ],
        },
      },
    },
  }));
  await f.start({ filter: '.structuredContent.messages[] | select(.a=="alex") | .v' });
  await until(() => f.messages.length);
  assert.match(f.messages[0], /RIGHT/);
  assert.doesNotMatch(f.messages[0], /WRONG/);
  assert.equal(await f.call('watch_list'), '[]');
});
test('projects large nested results and can cancel a running projection', async (t) => {
  let checks = 0;
  const f = fixture(t, async () => {
    checks++;
    return { isError: false, result: { content: [], structuredContent: { text: 'x'.repeat(4 << 20), id: 17 } } };
  });
  await f.start({ filter: '.id' });
  await until(() => f.messages.length === 1);
  assert.match(f.messages[0], /matched\n17/);
  await f.start({ filter: '0 | while(true; .+1) | select(false)' });
  await until(() => checks === 2);
  await f.call('watch_cancel', { id: 2 });
  await delay(80);
  assert.equal(f.messages.length, 1);
});

test('serial repeated checks including slow tool; false is evidence', async (t) => {
  let calls = 0,
    active = 0;
  const f = fixture(t, async () => {
    assert.equal(++active, 1);
    await delay(120);
    active--;
    return text(++calls === 1 ? 'pending' : 'ready');
  });
  await f.start({ filter: 'select(.=="ready") | false' });
  await until(() => f.messages.length);
  assert.match(f.messages[0], /matched\nfalse/);
  assert.equal(calls, 2);
});
test('cancel in flight; late tool return cannot wake', async (t) => {
  let resolve, sig;
  const f = fixture(t, (_, __, opts) => {
    sig = opts.signal;
    return new Promise((r) => (resolve = r));
  });
  await f.start();
  await until(() => resolve);
  assert.match(await f.call('watch_cancel', { id: 1 }), /Cancelled/);
  assert.ok(sig.aborted);
  resolve(text('late'));
  await delay(60);
  assert.deepEqual(f.messages, []);
});
test('wall-clock timeout aborts hung call and wakes only once', async (t) => {
  let resolve, sig;
  const f = fixture(t, (_, __, opts) => {
    sig = opts.signal;
    return new Promise((r) => (resolve = r));
  });
  await f.start({ timeoutSeconds: 1 });
  await until(() => f.messages.length);
  assert.ok(sig.aborted);
  resolve(text('late'));
  await delay(60);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /timed out/);
});
test('busy matches batched at idle; cancel retracts an unsent notice', async (t) => {
  const f = fixture(t, async (_, a) => text(a.v));
  f.busy();
  await Promise.all(['blue', 'green', 'cancel'].map((v) => f.start({ args: { v } })));
  const ready = async () => JSON.parse(await f.call('watch_list')).every((w) => w.ready);
  const end = Date.now() + 3000;
  while (!(await ready())) {
    assert.ok(Date.now() < end);
    await delay(10);
  }
  await f.call('watch_cancel', { id: 3 });
  assert.equal(f.messages.length, 0);
  f.settle();
  await until(() => f.messages.length);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /blue/);
  assert.match(f.messages[0], /green/);
  assert.doesNotMatch(f.messages[0], /cancel/);
});
for (const event of ['session_shutdown', 'session_tree'])
  test(event + ' clears watches, in-flight work and queued notices', async (t) => {
    let resolve;
    const f = fixture(t, (_, a) =>
      a.wait ? new Promise((r) => (resolve = r)) : Promise.resolve(text('ready')),
    );
    f.busy();
    await f.start();
    await f.start({ args: { wait: true } });
    await until(() => resolve);
    await delay(50);
    f.events[event]();
    resolve(text('late'));
    f.settle();
    await delay(300);
    assert.equal(await f.call('watch_list'), '[]');
    assert.deepEqual(f.messages, []);
  });
test('invalid filter and tool failure surface once rather than polling forever', async (t) => {
  let count = 0;
  const f = fixture(t, async (_, a) => {
    count++;
    return a.fail ? { ...text('access denied'), isError: true } : text('ok');
  });
  await f.start({ filter: '[' });
  await f.start({ args: { fail: true } });
  await until(() => f.messages.join('\n').includes('jq:') && f.messages.join('\n').includes('access denied'));
  assert.equal(count, 2);
  assert.equal(await f.call('watch_list'), '[]');
});
test('status snapshots separate checking from queued delivery without exposing tool data', async (t) => {
  const f = fixture(t, async (_, args) => text(args.secret));
  const changes = [];
  f.bus.on('pi-watch:status:changed:v1', (s) => changes.push(s));
  const status = (sessionId = 'fixture') => {
    let value;
    f.bus.emit('pi-watch:status:request:v1', {
      sessionId,
      respond: (s) => {
        value = s;
      },
    });
    return value;
  };
  const warming = () => f.events.cache_warming_decision({ action: 'stop' });
  assert.equal(warming(), undefined);
  assert.equal(status('other'), undefined);
  assert.deepEqual(status(), { sessionId: 'fixture', active: 0, watches: [] });
  f.busy();
  await f.start({ args: { secret: 'not-for-events' } });
  assert.equal(status().active, 1);
  assert.deepEqual(warming(), { action: 'warm' });
  assert.equal(status().watches[0].intervalSeconds, 1);
  status().watches.pop();
  assert.equal(status().watches.length, 1);
  await until(() => status().watches[0].ready);
  assert.equal(status().active, 0);
  assert.equal(warming(), undefined);
  f.settle();
  await until(() => f.messages.length === 1);
  assert.deepEqual(
    changes.map((s) => [s.active, s.watches.length]),
    [
      [1, 1],
      [0, 1],
      [0, 0],
    ],
  );
  assert.doesNotMatch(JSON.stringify(changes), /not-for-events/);
  for (const reset of ['cancel', 'session_tree', 'session_shutdown']) {
    await f.start({ filter: 'empty' });
    if (reset === 'cancel') await f.call('watch_cancel', { id: status().watches[0].id });
    else f.events[reset]();
    assert.deepEqual(changes.at(-1), { sessionId: 'fixture', active: 0, watches: [] });
    assert.equal(warming(), undefined);
  }
});
test('reports pending until the last check ends, not until delivery', async (t) => {
  const f = fixture(t, async () => text('ready'));
  f.busy();
  await f.start({ filter: 'empty' });
  await f.start();
  const end = Date.now() + 3000;
  while (!JSON.parse(await f.call('watch_list')).some(w => w.ready)) {
    assert.ok(Date.now() < end);
    await delay(10);
  }
  assert.equal(f.pending(), true);
  await f.call('watch_cancel', { id: 1 });
  assert.equal(f.pending(), false);
  assert.equal(f.messages.length, 0);
  for (const reset of ['session_tree', 'session_shutdown']) {
    await f.start({ filter: 'empty' });
    assert.equal(f.pending(), true);
    f.events[reset]();
    assert.equal(f.pending(), false);
  }
});
test('lookup prefers exact names, then exact Code Mode aliases, then a unique case-insensitive match', async (t) => {
  const calls = [];
  const f = fixture(t, async (name) => {
    calls.push(name);
    return text(name);
  }, ['bash', 'Tag', 'tag', 'READ-IT', 'read_it', 'Other-Tool']);
  for (const [input, expected] of [
    ['Bash', 'bash'], ['Tag', 'Tag'], ['tag', 'tag'], ['read_it', 'read_it'],
    ['READ_IT', 'READ-IT'], ['other-tool', 'Other-Tool'], ['OTHER_TOOL', 'Other-Tool'],
  ]) {
    const count = f.messages.length + 1;
    await f.start({ tool: input });
    await until(() => f.messages.length === count);
    assert.ok(f.messages.at(-1).includes(`(${expected}): matched`));
  }
  assert.deepEqual(calls, ['bash', 'Tag', 'tag', 'read_it', 'READ-IT', 'Other-Tool', 'Other-Tool']);
});
test('ambiguous case or alias lists the canonical names and arms no watch', async (t) => {
  const f = fixture(t, () => assert.fail('unexpected execution'), ['Tag', 'tag', 'Read-It', 'read_it']);
  await assert.rejects(f.start({ tool: 'TAG' }), /Use an exact tool name: Tag, tag/);
  await assert.rejects(f.start({ tool: 'Read_IT' }), /Use an exact tool name: Read-It, read_it/);
  assert.equal(await f.call('watch_list'), '[]');
});
test('unknown tool rejected before registration', async (t) => {
  const f = fixture(t, () => {});
  await assert.rejects(f.start({ tool: 'typo' }), /Not callable/);
  assert.equal(await f.call('watch_list'), '[]');
});
