import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConflictError, sessionStates } from '@everlit/core';
import { Store } from './index.js';

let store: Store;
beforeEach(() => {
  store = Store.open(':memory:');
});
afterEach(() => store.close());

function makeRepo() {
  return store.repos.create({
    full_name: 'me/shop',
    source_url: '/tmp/shop',
    default_branch: 'main',
    clone_path: '/var/lib/everlit/repos/shop.git',
  });
}

function makeSession(repoId: string, name = 'brave-otter-01') {
  return store.sessions.create({
    repo_id: repoId,
    name,
    origin: 'cli',
    mode: 'plan',
    prompt: 'Add a cart',
    branch: `everlit/${name}`,
    budget_usd: 3,
    max_turns: 120,
  });
}

describe('store', () => {
  it('migrates a file database once and reopens it', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'everlit-store-')), 'everlit.db');
    const a = Store.open(file);
    a.repos.create({ full_name: 'x/y', source_url: 'u', default_branch: 'main', clone_path: 'p' });
    a.close();
    const b = Store.open(file);
    expect(b.repos.byFullName('x/y')).toBeTruthy();
    expect(b.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    b.close();
  });

  it('creates a repo and a session and walks the session through every state', () => {
    const repo = makeRepo();
    expect(() => makeRepo()).toThrow(ConflictError);
    const s = makeSession(repo.id);
    expect(s.state).toBe('queued');

    const visited = new Set<string>([s.state]);
    const walk = (to: Parameters<typeof store.sessions.transition>[1], extra = {}) => {
      const next = store.sessions.transition(s.id, to, extra);
      visited.add(next.state);
      return next;
    };
    expect(walk('starting').started_at).toBeTruthy();
    walk('running');
    expect(walk('waiting', { wait_reason: 'approval' }).wait_reason).toBe('approval');
    expect(walk('running').wait_reason).toBeNull();
    walk('failed', { error: 'boom' });
    expect(walk('running').error).toBeNull();
    walk('ready_for_review');
    walk('queued');
    walk('starting');
    walk('running');
    walk('ready_for_review');
    expect(walk('merged').ended_at).toBeTruthy();

    const s2 = makeSession(repo.id, 'calm-heron-02');
    store.sessions.transition(s2.id, 'cancelled');
    visited.add('cancelled');
    const s3 = makeSession(repo.id, 'quick-lynx-03');
    for (const st of ['starting', 'running', 'ready_for_review', 'closed'] as const)
      store.sessions.transition(s3.id, st);
    visited.add('closed');

    expect([...visited].sort()).toEqual([...sessionStates].sort());
    expect(() => store.sessions.transition(s.id, 'running')).toThrow(/cannot go from merged/);
  });

  it('appends events and reads them back from a given seq', () => {
    const s = makeSession(makeRepo().id);
    const e1 = store.events.append(s.id, { type: 'text', text: 'hello' });
    const e2 = store.events.append(s.id, {
      type: 'tool_call',
      id: 't1',
      name: 'Read',
      input: { file_path: 'a' },
    });
    store.events.append(s.id, { type: 'text_delta', text: 'partial' });
    const e3 = store.events.append(s.id, { type: 'turn_end' });
    expect([e1.seq, e2.seq, e3.seq]).toEqual([1, 2, 3]);
    expect(store.events.lastSeq(s.id)).toBe(3);
    const after1 = store.events.since(s.id, 1);
    expect(after1.map((e) => e.type)).toEqual(['tool_call', 'turn_end']);
    expect(after1[0]!.payload).toEqual({ id: 't1', name: 'Read', input: { file_path: 'a' } });
    expect(store.events.since(s.id, 3)).toEqual([]);
  });

  it('orders the queue and finds startable sessions', () => {
    const repo = makeRepo();
    const a = makeSession(repo.id, 'a');
    const b = makeSession(repo.id, 'b');
    const c = makeSession(repo.id, 'c');
    store.sessions.update(c.id, { start_after: '2999-01-01T00:00:00.000Z' });
    expect(store.sessions.startable().map((s) => s.name)).toEqual(['a', 'b']);
    store.sessions.reorder([b.id]);
    expect(store.sessions.queue().map((s) => s.name)).toEqual(['b', 'a', 'c']);
    expect(store.sessions.frontOfQueue()).toBeLessThan(store.sessions.get(b.id)!.queue_position!);
    expect(store.sessions.find('a')!.id).toBe(a.id);
  });

  it('decides approvals once', () => {
    const s = makeSession(makeRepo().id);
    const ap = store.approvals.create(s.id, 'Bash', { command: 'pnpm build' });
    expect(store.approvals.pending()).toHaveLength(1);
    expect(store.approvals.decide(ap.id, 'approved', 'dashboard')!.status).toBe('approved');
    expect(store.approvals.decide(ap.id, 'denied', 'cli')).toBeUndefined();
  });

  it('pairs and revokes devices', () => {
    const user = store.users.create('owner');
    store.pairingCodes.create('h1', user.id, 'laptop', '2999-01-01T00:00:00.000Z');
    expect(store.pairingCodes.consume('h1')).toBeTruthy();
    expect(store.pairingCodes.consume('h1')).toBeUndefined();
    store.pairingCodes.create('h2', user.id, 'laptop', '2000-01-01T00:00:00.000Z');
    expect(store.pairingCodes.consume('h2')).toBeUndefined();

    const d = store.devices.create({
      user_id: user.id,
      name: 'mbp',
      kind: 'laptop',
      token_hash: 'tok',
    });
    expect(store.devices.activeByTokenHash('tok')!.id).toBe(d.id);
    expect(store.devices.revoke(d.id)).toBe(true);
    expect(store.devices.activeByTokenHash('tok')).toBeUndefined();
  });

  it('merges settings over defaults and validates patches', () => {
    expect(store.settings.get().runner.max_parallel_sessions).toBe(2);
    store.settings.patch({ runner: { max_parallel_sessions: 4 } });
    const s = store.settings.get();
    expect(s.runner.max_parallel_sessions).toBe(4);
    expect(s.runner.default_budget_usd).toBe(3);
    expect(() => store.settings.patch({ queue: { tonight_starts_at: '99:99' } })).toThrow();
  });

  it('leases non-overlapping port blocks', () => {
    const a = store.ports.lease('session', 's1', 3);
    const b = store.ports.lease('session', 's2', 3);
    expect(b).toBe(a + 3);
    expect(store.ports.lease('session', 's1', 3)).toBe(a);
    store.ports.release('session', 's1');
    expect(store.ports.lease('session', 's3', 2)).toBe(a);
    expect(store.ports.lease('session', 's4', 2)).toBe(b + 3);
  });

  it('keeps secret values write-only and flow states single-use', () => {
    const repo = makeRepo();
    store.secrets.set(repo.id, 'STRIPE', 'v1:enc');
    store.secrets.set(repo.id, 'STRIPE', 'v1:enc2');
    expect(store.secrets.names(repo.id).map((s) => s.name)).toEqual(['STRIPE']);
    expect(store.secrets.encryptedValues(repo.id)[0]!.value_enc).toBe('v1:enc2');

    store.flowStates.put('st', 'github_manifest', { org: null }, '2999-01-01T00:00:00.000Z');
    expect(store.flowStates.take('st', 'github_manifest')).toEqual({ org: null });
    expect(store.flowStates.take('st', 'github_manifest')).toBeUndefined();
  });
});
