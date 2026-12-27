// A fake ngrok for tests. Never opens a public tunnel.
// Its own options come first: --mode=ok|signed_out|busy|offline|other|exit_later --api-port=N
// --host=name --argv-file=path, then ngrok's: http 127.0.0.1:<port> --inspect=false ...
import { writeFileSync } from 'node:fs';
import http from 'node:http';

const own = {};
const rest = [];
for (const a of process.argv.slice(2)) {
  const m = /^--(mode|api-port|host|argv-file)=(.*)$/.exec(a);
  if (m && !rest.length) own[m[1]] = m[2];
  else rest.push(a);
}
if (own['argv-file']) writeFileSync(own['argv-file'], JSON.stringify({ args: rest, pid: process.pid, envToken: process.env.NGROK_AUTHTOKEN ?? null }));
const log = (o) => process.stdout.write(JSON.stringify({ t: new Date().toISOString(), ...o }) + '\n');
const target = rest[1];
const inspect = !rest.includes('--inspect=false');

// require_token: like a real ngrok with no sign-in of its own; a token starting with "bad" is refused.
if (own.mode === 'require_token') {
  const tok = process.env.NGROK_AUTHTOKEN;
  if (!tok) {
    log({ lvl: 'eror', msg: 'failed to auth', err: 'not authenticated ERR_NGROK_4018' });
    process.exit(1);
  }
  if (tok.startsWith('bad')) {
    log({ lvl: 'eror', msg: 'failed to auth', err: `The authtoken you specified is properly formed, but it is invalid. Your authtoken: ${tok} ERR_NGROK_107` });
    process.exit(1);
  }
}
switch (own.mode) {
  case 'signed_out':
    // Real ngrok can repeat the authtoken in errors; the hub must never show this text.
    log({ lvl: 'eror', msg: 'failed to auth', err: 'authentication failed: Your authtoken: FAKE-AUTHTOKEN-SHOULD-NOT-LEAK\n\nERR_NGROK_4018\n' });
    process.exit(1);
    break;
  case 'busy':
    log({ lvl: 'eror', msg: 'session closing', err: 'Your account is limited to 1 simultaneous ngrok agent sessions.\n\nERR_NGROK_108\n' });
    process.exit(1);
    break;
  case 'other':
    log({ lvl: 'eror', msg: 'session closing', err: 'something odd FAKE-AUTHTOKEN-SHOULD-NOT-LEAK ERR_NGROK_9999' });
    process.exit(1);
    break;
  case 'silent_exit':
    process.exit(1);
    break;
  case 'hang':
    setInterval(() => {}, 1000);
    break;
  case 'offline': {
    const tick = () =>
      log({ lvl: 'warn', msg: 'failed to reconnect session', err: 'failed to dial ngrok server with address "connect.ngrok-agent.com:443": dial tcp: lookup connect.ngrok-agent.com: no such host' });
    tick();
    setInterval(tick, 200);
    break;
  }
  default: {
    const port = Number(own['api-port']);
    const url = `https://${own.host}`;
    http
      .createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ tunnels: [{ name: 'command_line', public_url: url, proto: 'https', config: { addr: `http://${target}`, inspect } }], uri: '/api/tunnels' }));
      })
      .listen(port, '127.0.0.1', () => {
        log({ lvl: 'info', msg: 'starting web service', obj: 'web', addr: `127.0.0.1:${port}` });
        log({ lvl: 'info', msg: 'started tunnel', obj: 'tunnels', name: 'command_line', addr: `http://${target}`, url });
        if (own.mode === 'exit_later') setTimeout(() => process.exit(0), 1500);
      });
  }
}
