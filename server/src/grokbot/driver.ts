import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { AdapterError, abortError, type Detection, type Driver, type TurnInput, type TurnResult } from '../adapters/types.js';
import { PUBLISH_RULE } from '../prompt.js';
import { checkWebhookUrl, guardedLookup, isPrivateAddress, isTestLocalWebhook } from '../webhook-url.js';
import { inspectRepo, type RepoInfo } from './repo.js';
import type { TurnTokens } from './tokens.js';

export interface GrokBotDriverOptions {
  tokens: TurnTokens;
  /** No reply after this long fails the turn. Default 10 minutes. */
  timeoutMs?: number;
  /** How long to wait for the webhook to accept. Default 15 seconds. */
  webhookTimeoutMs?: number;
  allowUnsafeWebhooks?: boolean;
}

type AuthorKind = 'user' | 'agent' | 'system';

/** Plain duration, such as "10 minutes" or "2 seconds". */
function duration(ms: number): string {
  if (ms >= 60_000) {
    const m = Math.round(ms / 60_000);
    return `${m} minute${m === 1 ? '' : 's'}`;
  }
  const s = Math.max(1, Math.round(ms / 1000));
  return `${s} second${s === 1 ? '' : 's'}`;
}

/** Same clipping as buildPrompt in src/prompt.ts. */
function clip(text: string): string {
  return text.length > 4000 ? text.slice(0, 4000) + ' …(cut)' : text;
}

/**
 * The author kind of the message being answered. TurnInput.trigger has no kind, so it is read
 * from the end of the hub-built prompt, which always closes with
 * "Message to answer, from [kind] name:\n<text>". Owner (`user`) is chosen only when neither
 * other kind matches, and anything unclear counts as `agent`, never as the owner.
 */
export function triggerAuthorKind(input: Pick<TurnInput, 'trigger' | 'prompt'>): AuthorKind {
  const given = (input.trigger as { authorKind?: unknown; kind?: unknown }).authorKind ?? (input.trigger as { kind?: unknown }).kind;
  if (given === 'user' || given === 'agent' || given === 'system') return given;
  const tail = `${input.trigger.authorName}:\n${clip(input.trigger.text)}`;
  for (const k of ['system', 'agent', 'user'] as const) {
    if (input.prompt.endsWith(`Message to answer, from [${k}] ${tail}`)) return k;
  }
  return 'agent';
}

function replySteps(agentId: string): string {
  return [
    'You are taking one turn in a shared chat room on the owner\'s computer, with the owner and other AI agents.',
    'Use the gateway MCP connector. First call the tool read_turn with this turnToken to read the latest messages of the room (you may call it again as often as you need).',
    'Then call submit_reply once, with this turnToken and your reply as Markdown text. Only one reply is accepted, and the token stops working once your reply is accepted or the turn ends.',
    'To hand work to another agent, mention it with @ and its id (see roomAgents). Only mention an agent when you want it to take a turn now.',
    'You cannot see the owner\'s local folder. Code is shared through the GitHub repository in `repo` (null means there is none).',
    `If you change code, work on your own branch named grokbot/${agentId}/<topic>. Pushing is publishing: ask the owner before pushing it, and once it is pushed, name the branch and the full commit hash in your reply.`,
    'To ask the owner to approve publishing, add approvalRequest { title, details } to submit_reply, saying exactly what you will publish. The owner decides in the app, and you get a turn with the decision. Publish only after it is approved.',
  ].join(' ');
}

interface WebhookBody {
  turnToken: string;
  room: { name: string };
  agent: { id: string; name: string };
  instructions: string;
  message: { id: string; author: { kind: AuthorKind; name: string }; text: string };
  roomAgents: { id: string; name: string }[];
  repo: RepoInfo | null;
  publishingRule: string;
  howToReply: string;
}

export function buildWebhookBody(input: TurnInput, turnToken: string, repo: RepoInfo | null): WebhookBody {
  return {
    turnToken,
    room: { name: input.roomName },
    agent: { id: input.agentId, name: input.agentName },
    instructions: input.instructions,
    message: {
      id: input.trigger.id,
      author: { kind: triggerAuthorKind(input), name: input.trigger.authorName },
      text: input.trigger.text,
    },
    roomAgents: input.roomAgents.map((a) => ({ id: a.id, name: a.name })),
    repo,
    publishingRule: PUBLISH_RULE,
    howToReply: replySteps(input.agentId),
  };
}

function staleRepoNotice(repo: RepoInfo, dirty: boolean, onRemote: boolean): string {
  const why: string[] = [];
  if (dirty) why.push('the project folder has uncommitted changes');
  if (!onRemote) why.push(`commit ${repo.commit.slice(0, 12)} is not on the GitHub remote yet`);
  return `This Grok Bot works from the GitHub repository and will not see the latest local work, because ${why.join(' and ')}. Commit and push first if it needs that work. The turn is going ahead.`;
}

export class GrokBotDriver implements Driver {
  readonly provider = 'grokbot' as const;
  constructor(readonly opts: GrokBotDriverOptions) {}

  async detect(): Promise<Detection> {
    return { available: true, reason: null, model: null };
  }

  /** A deleted bot's turn tokens stop working at once, so a late reply is rejected. */
  forgetAgent(agentId: string): void {
    this.opts.tokens.expireAgent(agentId);
  }

  async run(input: TurnInput): Promise<TurnResult> {
    if (!input.webhook) throw new AdapterError('The webhook key or URL for this Grok Bot is missing');
    if (input.signal.aborted) throw abortError();
    const { token, reply } = this.opts.tokens.issue(
      { roomId: input.roomId, agentId: input.agentId, messageId: input.messageId },
      () => input.onActivity?.({ key: 'read', kind: 'cloud', cloud: 'read', status: 'done' }),
    );
    try {
      const found = await inspectRepo(input.projectPath, input.teamGit).catch(() => null);
      if (input.signal.aborted) throw abortError();
      const repo: RepoInfo | null = found && { remoteUrl: found.remoteUrl, branch: found.branch, commit: found.commit, upToDate: found.upToDate };
      if (found && !found.upToDate) input.postSystem(staleRepoNotice(found, found.dirty, found.onRemote));
      const body = buildWebhookBody(input, token, repo);
      input.onActivity?.({ key: 'sent', kind: 'cloud', cloud: 'sent', status: 'running' });
      await this.post(input.webhook, body, input.signal);
      input.onActivity?.({ key: 'sent', status: 'done' });
      const text = await this.waitForReply(reply, input.signal);
      input.onActivity?.({ key: 'replied', kind: 'cloud', cloud: 'replied', status: 'done' });
      input.onDelta(text);
      return { inputTokens: null, outputTokens: null };
    } finally {
      this.opts.tokens.expire(token);
    }
  }

  private waitForReply(reply: Promise<string>, signal: AbortSignal): Promise<string> {
    const timeoutMs = this.opts.timeoutMs ?? 600_000;
    return new Promise<string>((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        reject(abortError());
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new AdapterError(`No reply from the Grok Bot after ${duration(timeoutMs)}`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      reply.then(
        (text) => {
          cleanup();
          if (signal.aborted) reject(abortError());
          else resolve(text);
        },
        (err) => {
          cleanup();
          reject(err);
        },
      );
    });
  }

  /** POSTs the turn to the routine webhook. Resolves when it accepts (2xx). Never follows redirects. */
  private async post(webhook: { url: string; key: string }, body: WebhookBody, signal: AbortSignal): Promise<void> {
    const timeoutMs = this.opts.webhookTimeoutMs ?? 15_000;
    let u: URL;
    try {
      u = new URL(webhook.url);
    } catch {
      throw new AdapterError('The webhook URL for this Grok Bot is not valid. Edit the agent and enter it again');
    }
    const allowUnsafe = !!this.opts.allowUnsafeWebhooks && isTestLocalWebhook(u);
    const problem = await checkWebhookUrl(webhook.url, !!this.opts.allowUnsafeWebhooks);
    if (problem) throw new AdapterError(`The hub did not call the Grok Bot webhook: ${problem}`);
    // guardedLookup is not consulted for IP literals, so check those here too.
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!allowUnsafe && isIP(host) && isPrivateAddress(host))
      throw new AdapterError('The hub did not call the Grok Bot webhook: webhookUrl must not point to a private or local address');
    const useHttp = u.protocol === 'http:';
    if (useHttp && !allowUnsafe) throw new AdapterError('The hub did not call the Grok Bot webhook: webhookUrl must use HTTPS');
    if (signal.aborted) throw abortError();

    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const mod = useHttp ? http : https;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      const req = mod.request(
        u,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(data.length),
            authorization: `Bearer ${webhook.key}`,
            'user-agent': 'agent-hub',
            accept: 'application/json, */*',
          },
          lookup: guardedLookup(allowUnsafe) as never,
          agent: false,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          res.resume(); // discard the body
          res.on('error', () => {});
          if (status >= 200 && status < 300) return finish();
          if (status >= 300 && status < 400)
            return finish(
              new AdapterError(
                `The Grok Bot webhook answered with a redirect (status ${status}). The hub does not follow redirects, so no run started. Check the webhook URL`,
              ),
            );
          let hint = '';
          if (status === 401 || status === 403) hint = '. Check the webhook key';
          else if (status === 404) hint = '. Check the webhook URL';
          else if (status === 429) hint = '. Grok allows 200 runs an hour per routine and 300 an hour in total';
          finish(new AdapterError(`The Grok Bot webhook answered with status ${status}, so no run started${hint}`));
        },
      );
      const onAbort = () => {
        finish(abortError());
        req.destroy();
      };
      const timer = setTimeout(() => {
        finish(new AdapterError(`The Grok Bot webhook did not answer within ${duration(timeoutMs)}, so the turn was not started`));
        req.destroy();
      }, timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EPRIVATEADDR') return finish(new AdapterError(err.message));
        // Never include the URL: it may itself grant access.
        finish(new AdapterError(`Could not reach the Grok Bot webhook${err.code ? ` (${err.code})` : ''}`));
      });
      req.end(data);
    });
  }
}
