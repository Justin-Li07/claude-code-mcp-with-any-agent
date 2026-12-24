#!/usr/bin/env node
// `npm run sign-in-link`: opens a new single-use sign-in link for the owner's browser.
import path from 'node:path';
import { createSignInCode, openBrowser, signInUrl } from '../auth.js';
import { newId, nowIso, Store } from '../db.js';
import { SERVER_ROOT } from '../app.js';
import { confirmAtTerminal, hasTerminal } from './confirm.js';

const port = process.env.PORT ? Number(process.env.PORT) : 4317;
const dataDir = process.env.HUB_DATA_DIR ? path.resolve(process.env.HUB_DATA_DIR) : path.join(SERVER_ROOT, 'data');

// "Start app.cmd" runs this with --start-app when the app is already running. The owner has just
// double-clicked it, so it needs an interactive window but no typed word. Either way the code is
// never printed, it opens only in the default browser, and the app shows a notice.
const fromStartApp = process.argv.includes('--start-app');
if (fromStartApp) {
  if (!hasTerminal()) {
    console.error('A sign-in link opens only from a window you started yourself. Run `npm run sign-in-link` in server/.');
    process.exit(1);
  }
} else if (!(await confirmAtTerminal('open a new sign-in link for the hub in your browser', 'sign-in'))) process.exit(1);
const store = new Store(path.join(dataDir, 'hub.sqlite'));
try {
  const code = createSignInCode(store);
  const by = fromStartApp ? 'Start app.cmd, because the app was already running' : '`npm run sign-in-link`';
  store.insertNotice({ id: newId('ntc'), kind: 'sign_in_link_created', text: `A new sign-in link was created by ${by}.`, createdAt: nowIso() });
  openBrowser(signInUrl(port, code));
  console.log('A sign-in page was opened in your browser. The link works once, for 5 minutes.');
  console.log('If no page opened, run this command again from a desktop session.');
} finally {
  store.close();
}
