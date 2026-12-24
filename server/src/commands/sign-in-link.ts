#!/usr/bin/env node
// `npm run sign-in-link`: opens a new single-use sign-in link for the owner's browser.
import path from 'node:path';
import { createSignInCode, openBrowser, signInUrl } from '../auth.js';
import { newId, nowIso, Store } from '../db.js';
import { SERVER_ROOT } from '../app.js';
import { confirmAtTerminal } from './confirm.js';

const port = process.env.PORT ? Number(process.env.PORT) : 4317;
const dataDir = process.env.HUB_DATA_DIR ? path.resolve(process.env.HUB_DATA_DIR) : path.join(SERVER_ROOT, 'data');

if (!(await confirmAtTerminal('open a new sign-in link for the hub in your browser', 'sign-in'))) process.exit(1);
const store = new Store(path.join(dataDir, 'hub.sqlite'));
try {
  const code = createSignInCode(store);
  store.insertNotice({ id: newId('ntc'), kind: 'sign_in_link_created', text: 'A new sign-in link was created with `npm run sign-in-link`.', createdAt: nowIso() });
  openBrowser(signInUrl(port, code));
  console.log('A sign-in page was opened in your browser. The link works once, for 5 minutes.');
  console.log('If no page opened, run this command again from a desktop session.');
} finally {
  store.close();
}
