#!/usr/bin/env node
/** Prints which vendor agents this machine can run. Starts no turns and spends nothing. */
import { ClaudeAdapter, GeminiAdapter, GptAdapter, GrokAdapter } from './adapters/vendors.js';

for (const d of [new ClaudeAdapter(process.env), new GeminiAdapter(process.env), new GrokAdapter(process.env), new GptAdapter(process.env)]) {
  const r = await d.detect();
  console.log(`${d.provider.padEnd(7)} ${r.available ? 'ready' : 'unavailable'}${r.model ? `  model ${r.model}` : ''}${r.reason ? `  (${r.reason})` : ''}`);
}
