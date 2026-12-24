#!/usr/bin/env node
// `npm run owner-key`: shows the owner key, for setting up an MCP client.
import path from 'node:path';
import { OWNER_KEY_ACCOUNT } from '../auth.js';
import { newId, nowIso, Store } from '../db.js';
import { SERVER_ROOT } from '../app.js';
import { KeyringStore } from '../secrets.js';
import { confirmAtTerminal } from './confirm.js';

const dataDir = process.env.HUB_DATA_DIR ? path.resolve(process.env.HUB_DATA_DIR) : path.join(SERVER_ROOT, 'data');

if (!(await confirmAtTerminal('show the owner key, which lets a program use the hub\'s MCP tools as you', 'show'))) process.exit(1);
const key = await new KeyringStore().get(OWNER_KEY_ACCOUNT);
if (!key) {
  console.error('There is no owner key yet. Start the hub once with `npm start`, then run this again.');
  process.exit(1);
}
const store = new Store(path.join(dataDir, 'hub.sqlite'));
try {
  store.insertNotice({ id: newId('ntc'), kind: 'owner_key_shown', text: 'The owner key was shown with `npm run owner-key`.', createdAt: nowIso() });
} finally {
  store.close();
}
console.log(key);
console.error('Give this only to MCP clients you set up yourself, as an "Authorization: Bearer <key>" header. Never give it to an agent or put it in a project folder.');
