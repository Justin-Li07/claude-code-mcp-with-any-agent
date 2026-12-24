import type { Room } from '../api/types';

export interface RoomNode {
  room: Room;
  /** Team rooms started from this room (phase 2). Empty in phase 1. */
  children: RoomNode[];
}

export interface ProjectGroup {
  /** Stable key: the folder path, or "" for rooms without a folder. */
  key: string;
  label: string;
  path: string | null;
  rooms: RoomNode[];
}

export function folderLabel(path: string | null): string {
  if (!path) return 'No project folder';
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/**
 * Group rooms by project folder and nest team rooms under their parent.
 * Nesting is built now so phase 2 needs no sidebar rewrite.
 */
export function buildRoomGroups(rooms: Room[], search = ''): ProjectGroup[] {
  const q = search.trim().toLowerCase();
  const byId = new Map(rooms.map((r) => [r.id, r]));
  const nodes = new Map<string, RoomNode>(rooms.map((r) => [r.id, { room: r, children: [] }]));
  const roots: RoomNode[] = [];
  for (const r of rooms) {
    const parentId = r.team?.parentRoomId;
    const parent = parentId && byId.has(parentId) ? nodes.get(parentId) : undefined;
    if (parent) parent.children.push(nodes.get(r.id)!);
    else roots.push(nodes.get(r.id)!);
  }

  const matches = (n: RoomNode): boolean =>
    !q ||
    n.room.name.toLowerCase().includes(q) ||
    (n.room.projectPath ?? '').toLowerCase().includes(q) ||
    n.children.some(matches);

  const groups = new Map<string, ProjectGroup>();
  for (const n of roots) {
    if (!matches(n)) continue;
    const key = n.room.projectPath ?? '';
    let g = groups.get(key);
    if (!g) {
      g = { key, label: folderLabel(n.room.projectPath), path: n.room.projectPath, rooms: [] };
      groups.set(key, g);
    }
    g.rooms.push(n);
  }
  const newest = (n: RoomNode) => n.room.createdAt;
  const out = [...groups.values()];
  // ISO times sort as plain strings; localeCompare is much slower and this runs on every update.
  for (const g of out) g.rooms.sort((a, b) => (newest(a) < newest(b) ? 1 : newest(a) > newest(b) ? -1 : 0));
  // Folders alphabetically, rooms without a folder last.
  out.sort((a, b) => (a.key === '' ? 1 : b.key === '' ? -1 : a.label.localeCompare(b.label) || a.key.localeCompare(b.key)));
  return out;
}
