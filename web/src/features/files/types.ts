/** A file in a room (docs/contract/activity.md, fields for later slices). */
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

/** On the room's socket only. */
export type FilesEvent = { type: 'file.updated'; file: RoomFile };
