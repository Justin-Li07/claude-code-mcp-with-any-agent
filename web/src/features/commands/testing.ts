// For tests only.
import type { CommandRequest } from './types';

export function request(p: Partial<CommandRequest> = {}): CommandRequest {
  return {
    id: 'c1',
    roomId: 'r1',
    messageId: 'm1',
    agentId: 'claude',
    kind: 'command',
    command: 'npm test',
    why: null,
    cwd: 'C:\\code\\site',
    warnings: [],
    status: 'pending',
    scope: null,
    note: null,
    createdAt: '2026-12-27T08:00:00.000Z',
    expiresAt: '2099-01-01T00:00:00.000Z',
    decidedAt: null,
    ...p,
  };
}
