/**
 * Story 49 (design note item 12 B, options 1 + 3): the global proxy
 * password, the per-module proxy password + cookie string and the webhook
 * signing secret are sealed at rest in app.db `app_settings` — under
 * FMD_WEB_SECRET when set, else under a generated 0600 `secret.key` in the
 * data dir. Legacy plaintext rows are sealed in place at boot
 * (idempotently); a key that no longer opens a value is a logged,
 * treated-as-unset state, never a crash.
 *
 * Every assertion reads app.db RAW (better-sqlite3 on the file), and no
 * test value is ever printed: the checks are includes/regex only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { BootGatedStub, bootStubRuntime, type StubRuntime } from './boot-gated-stub.js';
import {
  openSecretFields,
  SETTINGS_KEY_FILE,
  SettingsSecrets,
} from '../../src/runtime/settings-secrets.js';
import { SecretBoxError } from '../../src/accounts/secret-box.js';

const PASS = 'proxy-pass-49aa';
const SECRET = 'hmac-secret-49bb';
const MODULE_PASS = 'module-pass-49cc';
const COOKIES = 'session=cookie-49dd';
const MODULE_ID = 'b'.repeat(32);
const ENV_SECRET_A = 'deployment-secret-a';
const ENV_SECRET_B = 'deployment-secret-b';
const ENVELOPE = /^enc1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+$/;

const PROXY = { type: 'HTTP', host: 'proxy.lan', port: '3128', user: 'op', pass: PASS } as const;
const WEBHOOK = { url: 'https://hooks.example/fmd', secret: SECRET } as const;

const dirs: string[] = [];
let stdout: string[] = [];

beforeEach((): void => {
  vi.stubEnv('FMD_WEB_SECRET', '');
  stdout = [];
  const real = process.stdout.write.bind(process.stdout);
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
    stdout.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return (real as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write);
});

afterEach((): void => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fmd-secrets-at-rest-'));
  dirs.push(dir);
  return dir;
}

async function boot(dataDir: string): Promise<StubRuntime> {
  return bootStubRuntime(dataDir, new BootGatedStub((): string => 'http://127.0.0.1:9', { registryReleased: true }));
}

/** The raw app_settings value (undefined when the row is absent). */
function rawSetting(dataDir: string, key: string): string | undefined {
  const db = new Database(path.join(dataDir, 'app.db'), { readonly: true });
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  } finally {
    db.close();
  }
}

function writeRawSetting(dataDir: string, key: string, value: string): void {
  const db = new Database(path.join(dataDir, 'app.db'));
  try {
    db.prepare(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, value);
  } finally {
    db.close();
  }
}

function allRawSettings(dataDir: string): string {
  const db = new Database(path.join(dataDir, 'app.db'), { readonly: true });
  try {
    return (db.prepare('SELECT key, value FROM app_settings').all() as { key: string; value: string }[])
      .map((row): string => `${row.key}=${row.value}`)
      .join('\n');
  } finally {
    db.close();
  }
}

function plaintextLeaks(haystack: string): string[] {
  return [PASS, SECRET, MODULE_PASS, COOKIES].filter((value): boolean => haystack.includes(value));
}

async function putSecrets(rt: StubRuntime): Promise<void> {
  const responses = [
    await rt.app.inject({ method: 'PUT', url: '/api/settings/proxy', payload: PROXY }),
    await rt.app.inject({ method: 'PUT', url: '/api/settings/webhook', payload: WEBHOOK }),
  ];
  expect(responses.map((r): number => r.statusCode)).toEqual([200, 200]);
}

function liveProxyPass(rt: StubRuntime): string | undefined {
  return rt.services.settings?.get().proxy.pass;
}

function liveWebhookSecret(rt: StubRuntime): string | undefined {
  return rt.services.settings?.getWebhookSettings().secret;
}

describe('settings secrets are sealed at rest (story 49)', (): void => {
  it('without FMD_WEB_SECRET: sealed under a generated 0600 secret.key, round-trips across a reboot', async (): Promise<void> => {
    const dataDir = tempDir();
    const keyFile = path.join(dataDir, SETTINGS_KEY_FILE);
    const first = await boot(dataDir);
    try {
      // First need, not first boot: no secret stored yet → no key file.
      expect(fs.existsSync(keyFile)).toBe(false);
      await putSecrets(first);
    } finally {
      await first.dispose();
    }
    const proxyRow = JSON.parse(rawSetting(dataDir, 'proxy.global') ?? '{}') as { pass: string; host: string };
    const webhookRow = JSON.parse(rawSetting(dataDir, 'webhook.config') ?? '{}') as { secret: string; url: string };
    expect(proxyRow.pass).toMatch(ENVELOPE);
    expect(proxyRow.host).toBe('proxy.lan');
    expect(webhookRow.secret).toMatch(ENVELOPE);
    expect(webhookRow.url).toBe(WEBHOOK.url);
    expect(plaintextLeaks(allRawSettings(dataDir))).toEqual([]);

    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(keyFile, 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readdirSync(dataDir).filter((name): boolean => name.endsWith('.tmp'))).toEqual([]);

    const second = await boot(dataDir);
    try {
      expect(liveProxyPass(second)).toBe(PASS);
      expect(liveWebhookSecret(second)).toBe(SECRET);
      const settings = (await second.app.inject({ method: 'GET', url: '/api/settings' })).json() as {
        proxy: { passSet: boolean };
        webhook: { secretSet: boolean };
      };
      expect(settings.proxy.passSet).toBe(true);
      expect(settings.webhook.secretSet).toBe(true);
    } finally {
      await second.dispose();
    }
    expect(plaintextLeaks(stdout.join(''))).toEqual([]);
  });

  it('with FMD_WEB_SECRET: sealed under the env secret, no key file is created', async (): Promise<void> => {
    vi.stubEnv('FMD_WEB_SECRET', ENV_SECRET_A);
    const dataDir = tempDir();
    const first = await boot(dataDir);
    try {
      await putSecrets(first);
    } finally {
      await first.dispose();
    }
    expect(fs.existsSync(path.join(dataDir, SETTINGS_KEY_FILE))).toBe(false);
    expect(plaintextLeaks(allRawSettings(dataDir))).toEqual([]);
    const second = await boot(dataDir);
    try {
      expect(liveProxyPass(second)).toBe(PASS);
      expect(liveWebhookSecret(second)).toBe(SECRET);
    } finally {
      await second.dispose();
    }
  });

  it('legacy plaintext rows are sealed in place on boot, idempotently, values intact', async (): Promise<void> => {
    const dataDir = tempDir();
    const schema = await boot(dataDir);
    await schema.dispose();
    writeRawSetting(dataDir, 'proxy.global', JSON.stringify(PROXY));
    writeRawSetting(
      dataDir,
      'webhook.config',
      JSON.stringify({ ...WEBHOOK, events: { chapterDownloaded: false } }),
    );
    writeRawSetting(
      dataDir,
      'modules.settings',
      JSON.stringify({
        [MODULE_ID]: { enabled: false, cookies: COOKIES, proxy: { type: 'SOCKS5', host: 's.lan', port: '1080', user: 'm', pass: MODULE_PASS } },
      }),
    );

    const migrated = await boot(dataDir);
    try {
      expect(liveProxyPass(migrated)).toBe(PASS);
      expect(liveWebhookSecret(migrated)).toBe(SECRET);
      expect(migrated.services.settings?.getWebhookSettings().events.chapterDownloaded).toBe(false);
    } finally {
      await migrated.dispose();
    }
    expect(plaintextLeaks(allRawSettings(dataDir))).toEqual([]);
    const modulesRow = JSON.parse(rawSetting(dataDir, 'modules.settings') ?? '{}') as Record<
      string,
      { enabled: boolean; cookies: string; proxy: { pass: string; host: string } }
    >;
    expect(modulesRow[MODULE_ID]?.enabled).toBe(false);
    expect(modulesRow[MODULE_ID]?.cookies).toMatch(ENVELOPE);
    expect(modulesRow[MODULE_ID]?.proxy.pass).toMatch(ENVELOPE);
    expect(modulesRow[MODULE_ID]?.proxy.host).toBe('s.lan');

    const before = allRawSettings(dataDir);
    const again = await boot(dataDir);
    try {
      expect(liveProxyPass(again)).toBe(PASS);
    } finally {
      await again.dispose();
    }
    // Idempotent: the second boot re-sealed nothing (same envelopes, same IVs).
    const after = allRawSettings(dataDir);
    for (const key of ['proxy.global', 'webhook.config', 'modules.settings']) {
      expect(after.split('\n').find((line): boolean => line.startsWith(`${key}=`))).toBe(
        before.split('\n').find((line): boolean => line.startsWith(`${key}=`)),
      );
    }
    expect(plaintextLeaks(stdout.join(''))).toEqual([]);
  });

  it('a wrong FMD_WEB_SECRET is a logged unset state, not a crash; the sealed row is kept', async (): Promise<void> => {
    vi.stubEnv('FMD_WEB_SECRET', ENV_SECRET_A);
    const dataDir = tempDir();
    const first = await boot(dataDir);
    try {
      await putSecrets(first);
    } finally {
      await first.dispose();
    }
    const sealedProxy = rawSetting(dataDir, 'proxy.global');

    vi.stubEnv('FMD_WEB_SECRET', ENV_SECRET_B);
    stdout = [];
    const second = await boot(dataDir);
    try {
      const settings = (await second.app.inject({ method: 'GET', url: '/api/settings' })).json() as {
        proxy: { passSet: boolean; host: string };
        webhook: { secretSet: boolean; url: string };
      };
      expect(settings.proxy).toMatchObject({ passSet: false, host: 'proxy.lan' });
      expect(settings.webhook).toMatchObject({ secretSet: false, url: WEBHOOK.url });
      expect(liveProxyPass(second)).toBe('');
    } finally {
      await second.dispose();
    }
    const lines = stdout.join('').split('\n').filter((line): boolean => line.includes('settings_secret_unreadable'));
    expect(lines.length).toBe(2);
    expect(lines.join('\n')).toContain('proxy.global');
    expect(lines.join('\n')).toContain('webhook.config');
    expect(plaintextLeaks(stdout.join(''))).toEqual([]);
    // Restoring the right key brings the value back: the row was not rewritten.
    expect(rawSetting(dataDir, 'proxy.global')).toBe(sealedProxy);
    vi.stubEnv('FMD_WEB_SECRET', ENV_SECRET_A);
    const third = await boot(dataDir);
    try {
      expect(liveProxyPass(third)).toBe(PASS);
    } finally {
      await third.dispose();
    }
  });

  it('a missing key file (restore without secret.key) is a logged unset state, not a crash', async (): Promise<void> => {
    const dataDir = tempDir();
    const first = await boot(dataDir);
    try {
      await putSecrets(first);
    } finally {
      await first.dispose();
    }
    fs.rmSync(path.join(dataDir, SETTINGS_KEY_FILE));
    stdout = [];
    const second = await boot(dataDir);
    try {
      expect(liveProxyPass(second)).toBe('');
      expect(liveWebhookSecret(second)).toBe('');
      // Re-entering the secret works and seals it under a fresh key file.
      const put = await second.app.inject({ method: 'PUT', url: '/api/settings/proxy', payload: PROXY });
      expect(put.statusCode).toBe(200);
    } finally {
      await second.dispose();
    }
    expect(stdout.join('')).toContain('settings_secret_unreadable');
    expect(fs.existsSync(path.join(dataDir, SETTINGS_KEY_FILE))).toBe(true);
    expect(JSON.parse(rawSetting(dataDir, 'proxy.global') ?? '{}').pass).toMatch(ENVELOPE);
  });

  it('values sealed under secret.key are re-sealed under FMD_WEB_SECRET once it is set', async (): Promise<void> => {
    const dataDir = tempDir();
    const first = await boot(dataDir);
    try {
      await putSecrets(first);
    } finally {
      await first.dispose();
    }
    vi.stubEnv('FMD_WEB_SECRET', ENV_SECRET_A);
    const second = await boot(dataDir);
    try {
      expect(liveProxyPass(second)).toBe(PASS);
    } finally {
      await second.dispose();
    }
    // The env secret alone now opens it: the key file is no longer needed.
    fs.rmSync(path.join(dataDir, SETTINGS_KEY_FILE));
    const third = await boot(dataDir);
    try {
      expect(liveProxyPass(third)).toBe(PASS);
      expect(liveWebhookSecret(third)).toBe(SECRET);
    } finally {
      await third.dispose();
    }
  });
});

describe('SettingsSecrets key file', (): void => {
  it('a second instance adopts the existing key (no clobber) and opens the first one\'s envelopes', (): void => {
    const dataDir = tempDir();
    const a = new SettingsSecrets({ dataDir, envSecret: (): undefined => undefined });
    const sealed = a.seal(PASS);
    const b = new SettingsSecrets({ dataDir, envSecret: (): undefined => undefined });
    expect(b.open(sealed)).toEqual({ value: PASS, status: 'sealed' });
    expect(b.open(b.seal(SECRET))).toEqual({ value: SECRET, status: 'sealed' });
    expect(a.open(b.seal(SECRET)).value).toBe(SECRET);
  });

  it('a malformed key file refuses to seal (typed error) and is never replaced', (): void => {
    const dataDir = tempDir();
    const keyFile = path.join(dataDir, SETTINGS_KEY_FILE);
    fs.writeFileSync(keyFile, 'not-a-key\n', { mode: 0o600 });
    const secrets = new SettingsSecrets({ dataDir, envSecret: (): undefined => undefined });
    expect((): string => secrets.seal(PASS)).toThrow(SecretBoxError);
    expect(fs.readFileSync(keyFile, 'utf8')).toBe('not-a-key\n');
  });

  it('a restored key file with loose permissions is tightened to 0600', (): void => {
    const dataDir = tempDir();
    const keyFile = path.join(dataDir, SETTINGS_KEY_FILE);
    fs.writeFileSync(keyFile, `${'a'.repeat(64)}\n`);
    fs.chmodSync(keyFile, 0o644);
    const secrets = new SettingsSecrets({ dataDir, envSecret: (): undefined => undefined });
    expect(secrets.open(secrets.seal(PASS)).value).toBe(PASS);
    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
  });

  it('an unwritable data dir is a typed seal error, and the boot open path never throws', (): void => {
    // A data dir whose parent is a regular file (ENOTDIR — fails even as root).
    const blocker = path.join(tempDir(), 'not-a-dir');
    fs.writeFileSync(blocker, '');
    const dataDir = path.join(blocker, 'data');
    const secrets = new SettingsSecrets({ dataDir, envSecret: (): undefined => undefined });
    expect((): string => secrets.seal(PASS)).toThrow(SecretBoxError);
    const opened = openSecretFields({ pass: PASS }, [['pass']], secrets);
    expect(opened.row).toEqual({ pass: PASS });
    expect(opened.migrated).toBeUndefined();
    expect(opened.sealError).toMatch(/FMD_WEB_SECRET/);
  });
});
