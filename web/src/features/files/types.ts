/** A file in a room (docs/ROADMAP.md, feature 3). */
export interface RoomFile {
  id: string;
  roomId: string;
  messageId: string | null;
  /** Untrusted. Cleaned for display by the hub; never a path. */
  name: string;
  size: number;
  sha256: string;
  /** From the bytes, not the name. */
  kind: 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'page' | 'other';
  mime: string;
  from: { kind: 'user' | 'agent' | 'grokbot'; id: string | null; name: string };
  /** false for a Grok Bot's file until it is reviewed. */
  reviewed: boolean;
  grokBots: boolean;
  createdAt: string;
}

/** On the room's socket. The field name `file` is a guess until the contract says. */
export type FilesEvent = { type: 'file.updated'; file: RoomFile };
