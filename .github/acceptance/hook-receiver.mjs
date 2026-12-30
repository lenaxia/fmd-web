// Webhook receiver for the acceptance workflow (.github/workflows/acceptance.yml):
// appends one JSON line per POST to the log file — event, the X-FMD-Signature
// header, whether it verifies as HMAC-SHA256 of the raw body under HOOK_SECRET
// (sigOk), and the parsed body. Always answers 204. Runs as a compose service
// (docker/compose.yml network) so the app container reaches it by name.
// Usage: HOOK_SECRET=… node hook-receiver.mjs [port=8099] [log=/out/hook.log]
import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';

const port = Number(process.argv[2] ?? 8099);
const logFile = process.argv[3] ?? '/out/hook.log';
const secret = process.env.HOOK_SECRET ?? '';

function verify(raw, header) {
  if (secret === '' || typeof header !== 'string' || !header.startsWith('sha256=')) return false;
  const want = Buffer.from(createHmac('sha256', secret).update(raw).digest('hex'));
  const got = Buffer.from(header.slice('sha256='.length));
  return want.length === got.length && timingSafeEqual(want, got);
}

http
  .createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200);
      res.end('ok');
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      let body = null;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        body = { unparsable: raw.toString('utf8').slice(0, 500) };
      }
      const sig = req.headers['x-fmd-signature'] ?? null;
      const entry = { t: new Date().toISOString(), path: req.url, event: body?.event ?? null, sig, sigOk: verify(raw, sig), body };
      fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
      res.writeHead(204);
      res.end();
    });
  })
  .listen(port, '0.0.0.0', () => console.log(`hook receiver on ${port} → ${logFile}`));

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
