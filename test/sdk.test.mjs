import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, getModel } from '@earendil-works/pi-ai/compat';
import { Type } from 'typebox';
import extension from '../watch.ts';

process.env.OPENAI_API_KEY = 'fixture-not-a-real-key';
// Real Pi routing and Code Mode with a scripted provider; no credentials required.
for (const mode of ['busy-pair', 'dispose-pending', 'dispose-ready'])
  test(mode, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'watch-sdk-')),
      agentDir = join(cwd, 'agent');
    mkdirSync(agentDir);
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const settingsManager = SettingsManager.inMemory({ defaultTools: ['+codemode'] });
    let hits = 0,
      first = false,
      unblock,
      observed = [],
      poll = [];
    const fixture = (pi) =>
      pi.registerTool({
        name: 'ticket-reader',
        label: 'Ticket',
        description: 'Read the test ticket.',
        parameters: Type.Object({ v: Type.String() }),
        async execute(_, p) {
          hits++;
          if (mode === 'dispose-pending') await new Promise((r) => poll.push(r));
          return { content: [{ type: 'text', text: p.v }], details: {} };
        },
      });
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      noContextFiles: true,
      extensionFactories: [createCodemodeExtension({ mode: 'only', models: false }), fixture, extension],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      model: getModel('openai', 'gpt-4o'),
      cwd,
      agentDir,
      resourceLoader,
      settingsManager,
      sessionManager: SessionManager.inMemory(cwd),
    });
    let calls = 0;
    session.agent.streamFunction = (m, c) => {
      const n = ++calls;
      observed.push(JSON.stringify(c.messages));
      const s = createAssistantMessageEventStream();
      const code = `const name=(await searchTools('ticket-reader')).find(t=>t.name==='ticket_reader').name; const ids=[]; for (const v of ['blue-evidence','green-evidence']) ids.push((await tools.watch({tool:v==='blue-evidence'?name.toUpperCase():name,args:{v},filter:'.'})).id); return ids`;
      const msg = {
        role: 'assistant',
        content:
          n === 1
            ? [{ type: 'toolCall', id: 'register', name: 'codemode', arguments: { code } }]
            : [{ type: 'text', text: 'ack' }],
        api: m.api,
        provider: m.provider,
        model: m.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: n === 1 ? 'toolUse' : 'stop',
        timestamp: Date.now(),
      };
      s.push({ type: 'start', partial: msg });
      const end = () => {
        s.push({ type: 'done', reason: msg.stopReason, message: msg });
        s.end();
      };
      if (n === 2 && mode !== 'dispose-pending') unblock = end;
      else setImmediate(end);
      return s;
    };
    session.subscribe((e) => {
      if (e.type === 'agent_settled') first = true;
    });
    await session.bindExtensions({ mode: 'rpc' });
    const prompt = session.prompt('fixture');
    async function until(f) {
      const end = Date.now() + 5000;
      while (!f()) {
        assert.ok(Date.now() < end, JSON.stringify(observed).slice(-1800));
        await delay(15);
      }
    }
    try {
      await until(() => hits === 2 && calls >= 2);
      if (mode === 'dispose-pending') {
        await prompt;
        session.dispose();
        poll.forEach((r) => r());
        await delay(350);
        return;
      }
      await delay(350);
      assert.equal(calls, 2);
      assert.equal(first, false);
      if (mode === 'dispose-ready') {
        session.dispose();
        unblock();
        await prompt.catch(() => {});
        await delay(400);
        return;
      }
      unblock();
      await prompt;
      await until(() => calls >= 3);
      await delay(350);
      assert.equal(calls, 3);
      assert.ok(observed[1].includes('[1,2]'));
      assert.match(observed[2], /Watch 1 \(ticket-reader\): matched/);
      assert.match(observed[2], /Watch 2 \(ticket-reader\): matched/);
    } finally {
      session.dispose();
    }
  });
