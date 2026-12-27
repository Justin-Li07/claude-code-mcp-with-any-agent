/**
 * "No paid usage" (docs/PROTOCOL.md): no agent ever uses an API key. These variables can switch a
 * CLI from the owner's subscription to API or cloud-provider billing, so the hub removes them from
 * the environment of every CLI it starts. Sources: Claude Code authentication and env-vars docs,
 * Codex auth and environment-variables docs, Gemini CLI authentication and configuration docs,
 * Grok Build overview.
 */
export const BILLING_VARS = [
  // Claude Code
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_VERTEX_PROJECT_ID',
  'ANTHROPIC_GOOGLE_CLOUD_PROJECT',
  'ANTHROPIC_FOUNDRY_BASE_URL',
  'ANTHROPIC_FOUNDRY_RESOURCE',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'ANTHROPIC_AWS_API_KEY',
  'ANTHROPIC_PROFILE',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_ORGANIZATION_ID',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'AWS_BEARER_TOKEN_BEDROCK',
  // Codex / OpenAI
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
  'AZURE_OPENAI_API_KEY',
  // Gemini CLI
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_VERTEX_BASE_URL',
  'CODE_ASSIST_ENDPOINT', // Gemini CLI: sends the Google sign-in's traffic to another server
  'GOOGLE_CLOUD_LOCATION',
  // Grok CLI
  'XAI_API_KEY',
  'GROK_API_KEY',
];

/** Any other variable that looks like an API key is removed too. */
const KEY_PATTERN = /API_KEY$/i;

/** A copy of the environment with every billing variable removed (names compared case-insensitively, as on Windows). */
/** Whether the hub removes this variable from every CLI's environment. */
export function isRemovedVar(name: string): boolean {
  const n = name.toUpperCase();
  return BILLING_VARS.some((v) => v.toUpperCase() === n) || KEY_PATTERN.test(name) || /^AGENT_HUB_/i.test(name) || /^GATEWAY_TOKEN$/i.test(name);
}

export function subscriptionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const drop = new Set(BILLING_VARS.map((v) => v.toUpperCase()));
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (drop.has(k.toUpperCase()) || KEY_PATTERN.test(k) || /^AGENT_HUB_/i.test(k) || /^GATEWAY_TOKEN$/i.test(k) || /^NGROK_AUTHTOKEN$/i.test(k)) continue; // the hub's own secrets too
    out[k] = v;
  }
  // Windows would otherwise look for a program in the project folder first, where an agent or a Grok
  // Bot commit could have put a git.exe.
  out.NoDefaultCurrentDirectoryInExePath = '1';
  return out;
}
