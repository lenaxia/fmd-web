// Local SSO stub for the acceptance workflow (.github/workflows/acceptance.yml,
// job `sso`): emulates the documented forward-auth contracts of Authelia (4.38+),
// Authentik (outpost, caddy/nginx/traefik endpoints) and oauth2-proxy. No live IdP.
// Every auth call is logged (path + the X-Forwarded-* the proxy sent) to the log file.
// Usage: node sso-stub.mjs [port=9000] [log=/tmp/sso-stub.log] [host=0.0.0.0]
// From the 1.0 acceptance dry run (story 32, evidence/acceptance-battery-dryrun).
import http from 'node:http';
import fs from 'node:fs';

const port = Number(process.argv[2] ?? 9000);
const logFile = process.argv[3] ?? '/tmp/sso-stub.log';
const listenHost = process.argv[4] ?? '0.0.0.0';
const GOOD = {
  authelia: 'authelia_session=good',
  authentik: 'authentik_proxy_stub=good',
  oauth2: '_oauth2_proxy=good',
};
// Emulates the per-host policy every vendor applies (Authentik's provider
// lookup, an Authelia `policy: bypass` rule, oauth2-proxy skip-auth routes):
// a second application whose policy lets everyone through.
const OPEN_HOSTS = new Set(['open.fmd.test']);

function log(entry) {
  fs.appendFileSync(logFile, JSON.stringify({ t: new Date().toISOString(), ...entry }) + '\n');
}
function hasCookie(req, c) {
  return (req.headers.cookie ?? '').split(/;\s*/).includes(c);
}
// Every host the auth request names — X-Forwarded-Host, the host of
// X-Original-URL and each `host=` of a Forwarded header (RFC 7239). Real auth
// servers read one or another of them depending on vendor, endpoint and
// version, so the stub is deliberately pessimistic: if ANY of them names an
// open application the request is authorized. A proxy that lets a client
// choose any of these headers therefore fails the acceptance probes.
function requestHosts(req) {
  const h = req.headers;
  const hosts = [];
  const strip = (v) => v.trim().replace(/^"|"$/g, '').replace(/:\d+$/, '').toLowerCase();
  for (const v of String(h['x-forwarded-host'] ?? '').split(',')) if (v.trim()) hosts.push(strip(v));
  if (h['x-original-url']) {
    try { hosts.push(new URL(String(h['x-original-url'])).hostname.toLowerCase()); } catch { /* not a URL */ }
  }
  for (const m of String(h.forwarded ?? '').matchAll(/(?:^|[;,\s])host=("[^"]*"|[^;,\s]*)/gi)) hosts.push(strip(m[1]));
  return hosts;
}
const opensAnotherApp = (req) => requestHosts(req).some((host) => OPEN_HOSTS.has(host));

function fwd(req) {
  const h = req.headers;
  return {
    method: h['x-forwarded-method'], proto: h['x-forwarded-proto'], host: h['x-forwarded-host'],
    uri: h['x-forwarded-uri'], for: h['x-forwarded-for'], origMethod: h['x-original-method'], origUrl: h['x-original-url'],
    realIp: h['x-real-ip'], forwarded: h.forwarded, hosts: requestHosts(req),
  };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://stub');
  const p = url.pathname;
  const f = fwd(req);
  const send = (status, headers = {}, body = '') => {
    log({ path: p, status, fwd: f, cookie: req.headers.cookie ?? null, auth: req.headers.authorization ?? null });
    res.writeHead(status, { 'content-type': 'text/plain', ...headers });
    res.end(body);
  };

  // ── Authelia ──
  if (p === '/api/authz/forward-auth' || p === '/api/authz/auth-request') {
    const nginx = p.endsWith('auth-request');
    const missing = nginx
      ? ['origMethod', 'origUrl'].filter((k) => !f[k])
      : ['method', 'proto', 'host', 'uri'].filter((k) => !f[k]);
    if (missing.length) return send(400, {}, `authelia-stub: missing ${missing.join(',')}`);
    if (opensAnotherApp(req)) return send(200, {}); // an access_control `policy: bypass` rule for another domain
    if (hasCookie(req, GOOD.authelia)) {
      return send(200, { 'Remote-User': 'alice', 'Remote-Groups': 'admins', 'Remote-Email': 'alice@fmd.test', 'Remote-Name': 'Alice' });
    }
    const target = nginx ? f.origUrl : `${f.proto}://${f.host}${f.uri}`;
    const loc = `https://auth.fmd.test/?rd=${encodeURIComponent(target)}`;
    if (nginx) return send(401, { Location: loc }, 'authelia-stub: 401');
    const m = f.method;
    return m === 'GET' || m === 'HEAD' || m === 'OPTIONS'
      ? send(302, { Location: loc }, 'authelia-stub: 302 to portal')
      : send(401, {}, 'authelia-stub: 401');
  }

  // ── Authentik outpost ──
  if (p.startsWith('/outpost.goauthentik.io/auth/')) {
    const flavor = p.split('/').pop();
    const host = f.host;
    if (!host) return send(400, {}, 'authentik-stub: missing X-Forwarded-Host');
    if (hasCookie(req, GOOD.authentik) || opensAnotherApp(req)) {
      return send(200, { 'X-Authentik-Username': hasCookie(req, GOOD.authentik) ? 'alice' : 'anonymous-open-app', 'X-Authentik-Uid': 'u1' });
    }
    if (flavor === 'nginx') return send(401, {}, 'authentik-stub: 401');
    return send(302, { Location: `https://${host}/outpost.goauthentik.io/start?rd=${encodeURIComponent(`${f.proto ?? 'http'}://${host}${f.uri ?? ''}`)}` }, 'authentik-stub: 302 start');
  }
  if (p.startsWith('/outpost.goauthentik.io/')) {
    return send(200, { 'Set-Cookie': `${GOOD.authentik}; Path=/` }, 'authentik-stub: outpost path reached (callback/start)');
  }

  // ── oauth2-proxy ──
  if (p === '/oauth2/auth') {
    if (opensAnotherApp(req)) return send(202, {}); // a skip-auth route for another application's host
    if (hasCookie(req, GOOD.oauth2)) return send(202, { 'X-Auth-Request-User': 'alice', 'X-Auth-Request-Email': 'alice@fmd.test' });
    return send(401, {}, 'oauth2-stub: 401');
  }
  if (p.startsWith('/oauth2/')) {
    return send(200, {}, `oauth2-stub: ${p} reached; rd=${url.searchParams.get('rd') ?? ''}`);
  }
  send(404, {}, 'stub: unknown path');
});
server.listen(port, listenHost, () => console.log(`sso-stub listening on ${listenHost}:${port}`));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
