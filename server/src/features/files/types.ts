// Types for files in the chat (docs/contract/files.md).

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

/** On the room's socket only. */
export type FilesEvent =
  | { type: 'file.updated'; file: RoomFile }
  | { type: 'file.deleted'; fileId: string; roomId: string; messageId: string | null };

/** An address that needs no sign-in: /media/<ticket>, for one file, read only. */
export interface FileTicket {
  url: string;
  expiresAt: string;
}
