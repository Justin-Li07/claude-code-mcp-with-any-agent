import { FakeHub } from '../fake-server/hub';

describe('fake hub options', () => {
  it('keeps defaults when a setting is passed as undefined (unset environment variable)', () => {
    const hub = new FakeHub({ seed: false, slowMs: undefined, grokbotDelayMs: undefined, grokbotTimeoutMs: undefined, chunkMs: undefined, log: () => {} });
    expect(hub.opts.slowMs).toBe(30_000);
    expect(hub.opts.grokbotDelayMs).toBe(4_000);
    expect(hub.opts.grokbotTimeoutMs).toBe(600_000);
    expect(hub.opts.chunkMs).toBe(60);
  });
});
