// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentOption } from '../src/api/types';
import { AppController } from '../src/state/appController';
import { AgentOptionsController } from '../src/features/addAgent/optionsController';
import { agentOptionsDeps } from '../src/features/addAgent/ConnectedOptions';
import { rawSocket, startHarness, waitFor, WS, type Harness } from './helpers';

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function control(body: object) {
  const res = await fetch(`${h.server.url}/__fake/agent-options`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  expect(res.status).toBe(200);
  return (await res.json()) as AgentOption[];
}

describe('one-button agents (fake hub, contract v1.20)', () => {
  it('lists claude, gpt, gemini with defaults, existing agents and the setup steps', async () => {
    h = await startHarness({ agentOptionsMs: 50 });
    const o = await h.api.agentOptions();
    expect(o.map((x) => x.provider)).toEqual(['claude', 'gpt', 'gemini']);
    const claude = o[0];
    expect(claude).toMatchObject({ state: 'ready', reason: null, agentIds: ['claude', 'claude-reviewer'] });
    expect(claude.defaults).toEqual({ id: 'claude-3', name: 'Claude 3', model: null });
    expect(o[2]).toMatchObject({ state: 'not_installed', setup: { install: { command: 'npm install -g @google/gemini-cli' } } });
    expect(o[1].setup.signIn.command).toBe('codex login');
  });

  it('refresh shows checking, then the new result, with events', async () => {
    h = await startHarness({ agentOptionsMs: 100 });
    const s = rawSocket(h.server.wsUrl());
    await s.opened;
    await control({ provider: 'gemini', state: 'ready', version: '0.9.0' });
    // The change shows only after a check.
    expect((await h.api.agentOptions())[2].state).toBe('not_installed');
    const p = h.api.refreshAgentOptions();
    await waitFor(() => s.events.some((e) => e.type === 'agent-options.updated' && e.options[2].state === 'checking'), 2000, 'checking');
    const after = await p;
    expect(after[2]).toMatchObject({ state: 'ready', version: '0.9.0', reason: null });
    await waitFor(() => s.events.some((e) => e.type === 'agent-options.updated' && e.options[2].state === 'ready'), 2000, 'ready event');
    s.close();
  });

  it('{ provider } alone returns the existing agent; another adds one; a double click makes no duplicate', async () => {
    h = await startHarness();
    const before = (await h.api.agents()).length;
    const existing = await h.api.createAgent({ provider: 'claude' });
    expect(existing.id).toBe('claude');
    expect((await h.api.agents()).length).toBe(before);

    const more = await h.api.createAgent({ provider: 'claude', another: true });
    expect(more).toMatchObject({ id: 'claude-3', name: 'Claude 3', provider: 'claude' });

    await h.api.deleteAgent('gpt');
    const [a, b] = await Promise.all([h.api.createAgent({ provider: 'gpt' }), h.api.createAgent({ provider: 'gpt' })]);
    expect(a.id).toBe(b.id);
    expect((await h.api.agents()).filter((x) => x.provider === 'gpt' && x.teamRoomId === null)).toHaveLength(1);
    // Deleted ids are never reused.
    expect(a.id).toBe('gpt-2');
  });

  it('deleting a team lead stops its unfinished teams and expires its waiting approvals', async () => {
    h = await startHarness();
    const pendingBefore = (await h.api.approvals({ status: 'pending' })).filter((x) => x.agentId === 'claude');
    expect(pendingBefore.length).toBeGreaterThan(0);
    const teamsBefore = (await h.api.rooms()).filter((r) => r.team?.startedBy.id === 'claude');
    await h.api.deleteAgent('claude');
    const rooms = await h.api.rooms();
    for (const t of teamsBefore) {
      const now = rooms.find((r) => r.id === t.id)!;
      if (t.team!.status === 'finished') expect(now.team!.status).toBe('finished');
      else expect(now.team!.status).toBe('stopped');
      expect(now.agentIds).not.toContain('claude');
    }
    const all = await h.api.approvals();
    for (const p of pendingBefore) expect(all.find((x) => x.id === p.id)?.status).toBe('expired');
    const parent = await h.api.messages(teamsBefore[0].team!.parentRoomId);
    expect(parent.some((m) => m.author.kind === 'system' && /its lead, Claude, was deleted/.test(m.text))).toBe(true);
  });

  it('the controller follows events and Check again', async () => {
    h = await startHarness({ agentOptionsMs: 80 });
    const app = new AppController(h.api, h.server.wsUrl(), WS, [20, 40], 0);
    app.start();
    const ctl = new AgentOptionsController(agentOptionsDeps(h.api, app));
    ctl.start();
    try {
      await waitFor(() => ctl.store.get().options?.length === 3, 4000, 'options');
      await waitFor(() => app.store.get().conn === 'live', 4000, 'live');
      await h.api.createAgent({ provider: 'gemini', another: true });
      await waitFor(() => (ctl.store.get().options?.[2].agentIds.length ?? 0) === 2, 4000, 'agentIds event');
      await control({ provider: 'gpt', state: 'not_signed_in' });
      await ctl.refresh();
      expect(ctl.store.get().options?.[1]).toMatchObject({ state: 'not_signed_in', reason: 'installed, but not signed in' });
      await control({ failRefresh: true });
      await ctl.refresh();
      expect(ctl.store.get().refreshError).toBeTruthy();
    } finally {
      ctl.stop();
      app.dispose();
    }
  });
});
