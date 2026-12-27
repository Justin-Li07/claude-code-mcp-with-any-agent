// Shared with the drivers, which must not load the feature itself.

/** The hub's tool Claude Code asks for permission: passed as --permission-prompt-tool. */
export const ASK_TOOL = 'ask_owner';
/** How long a request waits. The driver gives Claude Code a slightly longer limit. */
export const ASK_WAIT_MS = 24 * 60 * 60_000;
