import { memo } from 'react';
import type { Agent, Message } from '../api/types';
import { formatTime } from '../lib/time';
import { Avatar } from './AgentAvatar';
import { GrokBotWaiting } from './GrokBotWaiting';
import { Markdown } from './Markdown';

export const MessageItem = memo(function MessageItem({ message, agent }: { message: Message; agent?: Agent }) {
  const m = message;
  if (m.author.kind === 'system') {
    return (
      <li className="msg msg-system" data-status={m.status}>
        <div className="msg-system-body">
          <Markdown text={m.text} />
        </div>
      </li>
    );
  }
  const isUser = m.author.kind === 'user';
  const isGrokBot = agent?.provider === 'grokbot';
  const streaming = m.status === 'streaming';
  return (
    <li className={`msg ${isUser ? 'msg-user' : 'msg-agent'}`} data-status={m.status} aria-busy={streaming || undefined}>
      {!isUser && <Avatar name={m.author.name} provider={agent?.provider} />}
      <div className="msg-main">
        <div className="msg-head">
          <span className="msg-author">{m.author.name}</span>
          {!isUser && m.author.id && <span className="msg-id">@{m.author.id}</span>}
          <time className="msg-time" dateTime={m.createdAt}>
            {formatTime(m.createdAt)}
          </time>
          {m.status === 'stopped' && <span className="badge badge-muted">Stopped</span>}
          {m.status === 'failed' && <span className="badge badge-danger">Failed</span>}
        </div>
        <div className="msg-body">
          {m.text && <Markdown text={m.text} />}
          {streaming && !m.text && isGrokBot && <GrokBotWaiting since={m.createdAt} />}
          {streaming && !m.text && !isGrokBot && (
            <span className="typing" role="status" aria-label={`${m.author.name} is thinking`}>
              <i />
              <i />
              <i />
            </span>
          )}
          {streaming && m.text && <span className="stream-caret" aria-hidden="true" />}
          {m.status === 'failed' && (
            <p className="msg-error" role="note">
              {m.error ?? 'This message failed for an unknown reason.'}
            </p>
          )}
          {m.status === 'stopped' && !m.text && <p className="msg-note">Stopped before replying.</p>}
        </div>
      </div>
    </li>
  );
});
