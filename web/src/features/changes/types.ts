/** On the room's socket, after a turn that changed files and after each save (docs/ROADMAP.md, feature 4). */
export type ChangesEvent = { type: 'changes.updated'; roomId: string };
