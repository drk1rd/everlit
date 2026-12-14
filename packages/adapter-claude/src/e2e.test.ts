import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exec } from '@everlit/core';
import { EventCollector, noHands, type SessionContext } from '@everlit/agent';
import { ClaudeAdapter } from './index.js';

/*
 * Real-model checks for the Claude adapter (P4 done-when). They spend a little money, so they
 * run only with EVERLIT_E2E=1 and an ANTHROPIC_API_KEY:
 *
 *   EVERLIT_E2E=1 ANTHROPIC_API_KEY=... pnpm vitest run --project @everlit/adapter-claude e2e
 */
const enabled = process.env.EVERLIT_E2E === '1' && !!process.env.ANTHROPIC_API_KEY;
const T = 240_000;

describe.skipIf(!enabled)('Claude adapter against the real model', () => {
  it(
    'plans, builds, keeps the key out of Bash, is interrupted, resumes and stays under budget',
    async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-e2e-'));
      fs.writeFileSync(path.join(cwd, 'hello.txt'), 'hello\n');
      await exec('git', ['init', '--quiet'], { cwd });
      const key = process.env.ANTHROPIC_API_KEY!;
      const adapter = new ClaudeAdapter({
        apiKey: key,
        configDir: path.join(cwd, '.claude-config'),
        model: process.env.EVERLIT_E2E_MODEL ?? 'claude-opus-5-5',
        effort: 'low',
      });
      const asked: string[] = [];
      const ctx: SessionContext = {
        requestPermission: async (r) => (asked.push(r.toolName), 'allow'),
        hands: noHands,
      };
      const input = {
        sessionId: 'e2e',
        cwd,
        mode: 'plan' as const,
        maxTurns: 30,
        budgetUsd: 2,
        toolEnv: { PATH: process.env.PATH!, HOME: os.homedir() },
      };

      // 1. Plan mode: reads, changes nothing.
      const s = adapter.start(
        {
          ...input,
          firstMessage:
            "Read hello.txt. Plan how to change its text to 'hello world'. Don't edit anything yet; keep the plan to two lines.",
        },
        ctx,
      );
      const ev = new EventCollector(s);
      await ev.waitFor(() => ev.count('turn_end') >= 1, T, 'the plan');
      expect(fs.readFileSync(path.join(cwd, 'hello.txt'), 'utf8')).toBe('hello\n');

      // 2. Build mode: the change happens.
      await s.setMode('build');
      await s.send('Go ahead and make the change now.');
      await ev.waitFor(
        () =>
          fs.readFileSync(path.join(cwd, 'hello.txt'), 'utf8').includes('hello world') &&
          ev.count('turn_end') >= 2,
        T,
        'the edit',
      );

      // 3. The API key is not visible to commands the agent runs.
      await s.send(
        'Run exactly this shell command and tell me its output: printenv ANTHROPIC_API_KEY || echo NOT_SET',
      );
      await ev.waitFor(() => ev.count('turn_end') >= 3, T, 'the printenv turn');
      const all = JSON.stringify(ev.events);
      expect(all).not.toContain(key);
      expect(all).toContain('NOT_SET');
      expect(asked).toContain('Bash');

      // 4. Interrupt stops the step but not the session.
      await s.send('Count from 1 to 2000, one number per line, in your reply. Do not use tools.');
      await ev.waitFor(
        () => ev.events.filter((e) => e.type === 'text_delta').length > 5,
        T,
        'streaming',
      );
      await s.interrupt();
      await ev.waitFor(() => ev.count('turn_end') >= 4, T, 'turn end after interrupt');
      expect(ev.ended).toBe(false);

      // 5. Close, then resume the same conversation by id.
      const id = (ev.events.find((e) => e.type === 'agent_session') as { id: string }).id;
      await s.close();
      const r = adapter.start(
        {
          ...input,
          mode: 'build',
          resumeAgentSessionId: id,
          firstMessage: 'In one word: which file did you change earlier?',
        },
        ctx,
      );
      const ev2 = new EventCollector(r);
      await ev2.waitFor(() => ev2.count('turn_end') >= 1, T, 'the resumed turn');
      expect((ev2.events.find((e) => e.type === 'agent_session') as { id: string }).id).toBe(id);
      expect(JSON.stringify(ev2.events.filter((e) => e.type === 'text'))).toMatch(/hello/i);
      await r.close();

      const spent = [...ev.events, ...ev2.events]
        .filter((e) => e.type === 'cost')
        .reduce((m, e) => Math.max(m, (e as { usd: number }).usd), 0);
      expect(spent).toBeLessThan(input.budgetUsd);
    },
    T * 6,
  );
});
