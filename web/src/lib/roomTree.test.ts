import { room } from '../test/fakes';
import { buildRoomGroups, folderLabel } from './roomTree';

describe('buildRoomGroups', () => {
  const rooms = [
    room({ id: 'a', name: 'API design', projectPath: 'C:\\code\\shop', createdAt: '2026-12-01T00:00:00Z' }),
    room({ id: 'b', name: 'Bugs', projectPath: 'C:\\code\\shop', createdAt: '2026-12-02T00:00:00Z' }),
    room({ id: 'c', name: 'Scratch', projectPath: null }),
    room({ id: 'd', name: 'Docs', projectPath: '/home/me/atlas' }),
  ];

  it('groups by project folder, folders A to Z, no-folder last, newest room first', () => {
    const g = buildRoomGroups(rooms);
    expect(g.map((x) => x.label)).toEqual(['atlas', 'shop', 'No project folder']);
    expect(g[1].rooms.map((n) => n.room.id)).toEqual(['b', 'a']);
  });

  it('filters by room name or folder', () => {
    expect(buildRoomGroups(rooms, 'bug').flatMap((g) => g.rooms.map((n) => n.room.id))).toEqual(['b']);
    expect(buildRoomGroups(rooms, 'atlas').flatMap((g) => g.rooms.map((n) => n.room.id))).toEqual(['d']);
  });

  it('nests team rooms under their parent so phase 2 fits', () => {
    const team = room({
      id: 't',
      name: 'Team',
      projectPath: 'C:\\code\\shop',
      team: { parentRoomId: 'a', goal: '', startedBy: { id: 'claude', name: 'Claude' }, leadId: 'claude', branch: null, turnLimit: 8, status: 'working', summary: null },
    });
    const g = buildRoomGroups([...rooms, team]);
    const shop = g.find((x) => x.label === 'shop')!;
    expect(shop.rooms.map((n) => n.room.id)).toEqual(['b', 'a']);
    expect(shop.rooms[1].children.map((n) => n.room.id)).toEqual(['t']);
  });

  it('labels folders by their last part', () => {
    expect(folderLabel('C:\\a\\b\\')).toBe('b');
    expect(folderLabel(null)).toBe('No project folder');
  });
});
