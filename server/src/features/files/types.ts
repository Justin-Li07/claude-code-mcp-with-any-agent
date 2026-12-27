// Types for files in the chat (docs/contract/activity.md, "Fields added for later slices").

export interface RoomFile {
  id: string;
  roomId: string;
  messageId: string | null;
  /** Cleaned for display; never used as a path. */
  name: string;
  size: number;
  sha256: string;
  kind: 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'page' | 'other';
  mime: string;
  from: { kind: 'user' | 'agent' | 'grokbot'; id: string | null; name: string };
  /** False for a Grok Bot's file until it is reviewed. */
  reviewed: boolean;
  /** The owner lets Grok Bots see this file. */
  grokBots: boolean;
  createdAt: string;
}

/** Events of this feature. Slice 3A replaces never. */
export type FilesEvent = never;
