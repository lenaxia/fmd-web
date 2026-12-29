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
import { BootGatedStub, STUB_MODULE_ID, bootStubRuntime, type StubRuntime } from './boot-gated-stub.js';
import {
  openSecretFields,
  SETTINGS_KEY_FILE,
  SettingsSecrets,
} from '../../src/runtime/settings-secrets.js';
import {
  ACCOUNT_SECRET_PURPOSE,
  deriveSecretKey,
  openSecret,
  sealSecret,
  SecretBoxError,
  SETTINGS_SECRET_PURPOSE,
} from '../../src/accounts/secret-box.js';

const PASS = 'proxy-pass-49aa';
const SECRET = 'hmac-secret-49bb';
const MODULE_PASS = 'module-pass-49cc';
const COOKIES = 'session=cookie-49dd';
const MODULE_ID = 'b'.repeat(32);
const ENV_SECRET_A = 'deployment-secret-a';
const ENV_SECRET_B = 'deployment-secret-b';
const AAD = 'fmd-web settings test:pass';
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

/** The raw bytes of app.db + its WAL (as `strings app.db app.db-wal` sees them). */
function rawDbBytes(dataDir: string): Buffer {
  return Buffer.concat(
    ['app.db', 'app.db-wal'].map((name): Buffer => {
      const file = path.join(dataDir, name);
      return fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
    }),
  );
}

function bytesLeaks(bytes: Buffer): string[] {
  return [PASS, SECRET, MODULE_PASS, COOKIES].filter((value): boolean => bytes.includes(Buffer.from(value, 'utf8')));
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
    const sealed = a.seal(PASS, AAD);
    const b = new SettingsSecrets({ dataDir, envSecret: (): undefined => undefined });
    expect(b.open(sealed, AAD)).toEqual({ value: PASS, status: 'sealed' });
    expect(b.open(b.seal(SECRET, AAD), AAD)).toEqual({ value: SECRET, status: 'sealed' });
    expect(a.open(b.seal(SECRET, AAD), AAD).value).toBe(SECRET);
  });

  it('a malformed key file refuses to seal (typed error) and is never replaced', (): void => {
    const dataDir = tempDir();
    const keyFile = path.join(dataDir, SETTINGS_KEY_FILE);
    fs.writeFileSync(keyFile, 'not-a-key\n', { mode: 0o600 });
    const secrets = new SettingsSecrets({ dataDir, envSecret: (): undefined => undefined });
    expect((): string => secrets.seal(PASS, AAD)).toThrow(SecretBoxError);
    expect(fs.readFileSync(keyFile, 'utf8')).toBe('not-a-key\n');
  });

  it('a restored key file with loose permissions is tightened to 0600', (): void => {
    const dataDir = tempDir();
    const keyFile = path.join(dataDir, SETTINGS_KEY_FILE);
    fs.writeFileSync(keyFile, `${'a'.repeat(64)}\n`);
    fs.chmodSync(keyFile, 0o644);
    const secrets = new SettingsSecrets({ dataDir, envSecret: (): undefined => undefined });
    expect(secrets.open(secrets.seal(PASS, AAD), AAD).value).toBe(PASS);
    expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
  });

  it('an unwritable data dir is a typed seal error, and the boot open path never throws', (): void => {
    // A data dir whose parent is a regular file (ENOTDIR — fails even as root).
    const blocker = path.join(tempDir(), 'not-a-dir');
    fs.writeFileSync(blocker, '');
    const dataDir = path.join(blocker, 'data');
    const secrets = new SettingsSecrets({ dataDir, envSecret: (): undefined => undefined });
    expect((): string => secrets.seal(PASS, AAD)).toThrow(SecretBoxError);
    const opened = openSecretFields({ pass: PASS }, 'proxy.global', [['pass']], secrets);
    expect(opened.row).toEqual({ pass: PASS });
    expect(opened.migrated).toBeUndefined();
    expect(opened.sealError).toMatch(/FMD_WEB_SECRET/);
  });
});

describe('story 49 review: no plaintext remnants after the legacy migration', (): void => {
  it('the old plaintext bytes are gone from app.db and app.db-wal, while running and after close; the scrub runs once', async (): Promise<void> => {
    const dataDir = tempDir();
    const schema = await boot(dataDir);
    await schema.dispose();
    // The 0.6.0 shape, written (and re-written) the way the old release did.
    writeRawSetting(dataDir, 'proxy.global', JSON.stringify({ ...PROXY, port: '1' }));
    writeRawSetting(dataDir, 'proxy.global', JSON.stringify(PROXY));
    writeRawSetting(dataDir, 'webhook.config', JSON.stringify({ ...WEBHOOK, events: {} }));
    writeRawSetting(
      dataDir,
      'modules.settings',
      JSON.stringify({
        [MODULE_ID]: { cookies: COOKIES, proxy: { type: 'SOCKS5', host: 's.lan', port: '1080', user: 'm', pass: MODULE_PASS } },
      }),
    );
    expect(bytesLeaks(rawDbBytes(dataDir)).length).toBe(4);

    const migrated = await boot(dataDir);
    try {
      expect(liveProxyPass(migrated)).toBe(PASS);
      expect(liveWebhookSecret(migrated)).toBe(SECRET);
      // While the app runs: neither the main file nor the WAL holds them.
      expect(bytesLeaks(rawDbBytes(dataDir))).toEqual([]);
    } finally {
      await migrated.dispose();
    }
    expect(bytesLeaks(rawDbBytes(dataDir))).toEqual([]);
    expect(rawSetting(dataDir, 'secrets.scrubPending')).toBeUndefined();
    expect(stdout.join('')).not.toContain('settings_secret_scrub_failed');

    // Once only: a later boot finds nothing to seal and does not scrub again.
    stdout = [];
    const again = await boot(dataDir);
    await again.dispose();
    expect(stdout.join('')).not.toContain('pre-seal plaintext scrubbed');
  });

  it('crash-safe: a pending scrub marker left by an interrupted boot is honored on the next boot', async (): Promise<void> => {
    const dataDir = tempDir();
    const schema = await boot(dataDir);
    await schema.dispose();
    // The state after a crash between "rows sealed" and "scrub done".
    writeRawSetting(dataDir, 'secrets.scrubPending', '1');
    const next = await boot(dataDir);
    await next.dispose();
    expect(rawSetting(dataDir, 'secrets.scrubPending')).toBeUndefined();
  });
});

describe('story 49 review: settings secrets have their own key (HKDF domain separation)', (): void => {
  it('the settings purpose derives a different key than the account fields for the same secret', (): void => {
    const settingsKey = deriveSecretKey(ENV_SECRET_A, SETTINGS_SECRET_PURPOSE);
    const accountKey = deriveSecretKey(ENV_SECRET_A, ACCOUNT_SECRET_PURPOSE);
    expect(settingsKey.length).toBe(32);
    expect(settingsKey.equals(accountKey)).toBe(false);
    // An envelope of one purpose never opens as the other.
    const settingsEnvelope = sealSecret(SECRET, ENV_SECRET_A, { purpose: SETTINGS_SECRET_PURPOSE });
    expect((): string => openSecret(settingsEnvelope, ENV_SECRET_A)).toThrow(SecretBoxError);
    expect(openSecret(settingsEnvelope, ENV_SECRET_A, { purpose: SETTINGS_SECRET_PURPOSE })).toBe(SECRET);
  });

  it('values sealed under the shared accounts key are re-sealed under the settings key once; later an account envelope pasted into a settings field does not open', async (): Promise<void> => {
    vi.stubEnv('FMD_WEB_SECRET', ENV_SECRET_A);
    const dataDir = tempDir();
    const schema = await boot(dataDir);
    await schema.dispose();
    // The pre-review head: accounts derivation, no AAD, no format marker.
    const db = new Database(path.join(dataDir, 'app.db'));
    db.prepare("DELETE FROM app_settings WHERE key = 'secrets.settingsFormat'").run();
    db.close();
    const shared = sealSecret(SECRET, ENV_SECRET_A);
    writeRawSetting(dataDir, 'webhook.config', JSON.stringify({ ...WEBHOOK, secret: shared }));

    const migrated = await boot(dataDir);
    try {
      expect(liveWebhookSecret(migrated)).toBe(SECRET);
    } finally {
      await migrated.dispose();
    }
    const resealed = (JSON.parse(rawSetting(dataDir, 'webhook.config') ?? '{}') as { secret: string }).secret;
    expect(resealed).toMatch(ENVELOPE);
    expect(resealed).not.toBe(shared);
    expect((): string => openSecret(resealed, ENV_SECRET_A)).toThrow(SecretBoxError);

    // The fallback is retired: an account-field envelope pasted in now fails.
    writeRawSetting(dataDir, 'webhook.config', JSON.stringify({ ...WEBHOOK, secret: sealSecret(SECRET, ENV_SECRET_A) }));
    const pasted = await boot(dataDir);
    try {
      expect(liveWebhookSecret(pasted)).toBe('');
      const settings = (await pasted.app.inject({ method: 'GET', url: '/api/settings' })).json() as {
        webhook: { secretState: string };
      };
      expect(settings.webhook.secretState).toBe('sealed-unreadable');
    } finally {
      await pasted.dispose();
    }
  });

  it('an envelope copied from one settings field into another fails authentication (AAD = row + field)', async (): Promise<void> => {
    const dataDir = tempDir();
    const first = await boot(dataDir);
    try {
      await putSecrets(first);
    } finally {
      await first.dispose();
    }
    const proxyRow = JSON.parse(rawSetting(dataDir, 'proxy.global') ?? '{}') as { pass: string };
    writeRawSetting(dataDir, 'webhook.config', JSON.stringify({ ...WEBHOOK, secret: proxyRow.pass }));
    const second = await boot(dataDir);
    try {
      expect(liveProxyPass(second)).toBe(PASS);
      expect(liveWebhookSecret(second)).toBe('');
    } finally {
      await second.dispose();
    }
  });
});

describe('story 49 review: an unreadable sealed secret survives saves that keep it', (): void => {
  async function bootRegistry(dataDir: string): Promise<StubRuntime> {
    const rt = await boot(dataDir);
    await rt.bootstrap.run();
    return rt;
  }

  const MODULE_PROXY = { type: 'SOCKS5', host: 's.lan', port: '1080', user: 'm', pass: MODULE_PASS } as const;

  async function sealAll(dataDir: string): Promise<void> {
    const rt = await bootRegistry(dataDir);
    try {
      await putSecrets(rt);
      const puts = [
        await rt.app.inject({ method: 'PUT', url: `/api/modules/${STUB_MODULE_ID}`, payload: { proxy: MODULE_PROXY } }),
        await rt.app.inject({ method: 'PUT', url: `/api/modules/${STUB_MODULE_ID}`, payload: { cookies: COOKIES } }),
      ];
      expect(puts.map((r): number => r.statusCode)).toEqual([200, 200]);
    } finally {
      await rt.dispose();
    }
  }

  it('missing key → unrelated saves (webhook events, proxy port, module enable) → key restored → every old secret works', async (): Promise<void> => {
    const dataDir = tempDir();
    await sealAll(dataDir);
    const keyFile = path.join(dataDir, SETTINGS_KEY_FILE);
    const keyBackup = fs.readFileSync(keyFile);
    fs.rmSync(keyFile);

    const keyless = await bootRegistry(dataDir);
    try {
      const before = (await keyless.app.inject({ method: 'GET', url: '/api/settings' })).json() as {
        proxy: { passSet: boolean; passState: string };
        webhook: { secretSet: boolean; secretState: string };
      };
      expect(before.proxy).toMatchObject({ passSet: false, passState: 'sealed-unreadable' });
      expect(before.webhook).toMatchObject({ secretSet: false, secretState: 'sealed-unreadable' });
      const modules = (await keyless.app.inject({ method: 'GET', url: '/api/modules' })).json() as {
        modules: { id: string; proxy: { passState: string } | null }[];
      };
      expect(modules.modules.find((m): boolean => m.id === STUB_MODULE_ID)?.proxy?.passState).toBe('sealed-unreadable');

      const saves = [
        // same url, secret omitted, only the toggles change
        await keyless.app.inject({
          method: 'PUT',
          url: '/api/settings/webhook',
          payload: { url: WEBHOOK.url, events: { chapterDownloaded: false } },
        }),
        // same host + user, pass omitted, only the port changes
        await keyless.app.inject({
          method: 'PUT',
          url: '/api/settings/proxy',
          payload: { type: PROXY.type, host: PROXY.host, port: '8080', user: PROXY.user },
        }),
        // a module save that touches neither its proxy nor its cookies
        await keyless.app.inject({ method: 'PUT', url: `/api/modules/${STUB_MODULE_ID}`, payload: { enabled: false } }),
        // a module proxy save that keeps the stored password (same host + user, no pass)
        await keyless.app.inject({
          method: 'PUT',
          url: `/api/modules/${STUB_MODULE_ID}`,
          payload: { proxy: { type: MODULE_PROXY.type, host: MODULE_PROXY.host, port: '2080', user: MODULE_PROXY.user } },
        }),
      ];
      expect(saves.map((r): number => r.statusCode)).toEqual([200, 200, 200, 200]);
      const after = saves[1]?.json() as { proxy: { passState: string }; webhook: { secretState: string } };
      expect(after.proxy.passState).toBe('sealed-unreadable');
      expect(after.webhook.secretState).toBe('sealed-unreadable');
    } finally {
      await keyless.dispose();
    }
    expect(fs.existsSync(keyFile)).toBe(false);
    fs.writeFileSync(keyFile, keyBackup, { mode: 0o600 });

    const restored = await bootRegistry(dataDir);
    try {
      expect(restored.services.settings?.get().proxy).toMatchObject({ port: '8080', pass: PASS });
      expect(restored.services.settings?.getWebhookSettings()).toMatchObject({
        secret: SECRET,
        events: expect.objectContaining({ chapterDownloaded: false }) as unknown,
      });
      const registry = restored.services.modules as unknown as {
        getCookies(id: string): string | undefined;
        getProxyOverride(id: string): { port: string; pass: string } | null;
      };
      expect(registry.getCookies(STUB_MODULE_ID)).toBe(COOKIES);
      expect(registry.getProxyOverride(STUB_MODULE_ID)).toMatchObject({ port: '2080', pass: MODULE_PASS });
    } finally {
      await restored.dispose();
    }
    expect(plaintextLeaks(stdout.join(''))).toEqual([]);
  });

  it('only an explicit clear or a new value replaces it — and a new webhook url drops it (the existing rule)', async (): Promise<void> => {
    const dataDir = tempDir();
    await sealAll(dataDir);
    const keyFile = path.join(dataDir, SETTINGS_KEY_FILE);
    const keyBackup = fs.readFileSync(keyFile);
    fs.rmSync(keyFile);

    const keyless = await bootRegistry(dataDir);
    try {
      const saves = [
        // explicit clear
        await keyless.app.inject({ method: 'PUT', url: '/api/settings/proxy', payload: { ...PROXY, pass: '' } }),
        // a NEW destination never inherits the stored secret (PR #3 review rule)
        await keyless.app.inject({ method: 'PUT', url: '/api/settings/webhook', payload: { url: 'https://other.example/hook' } }),
        // explicit cookie clear
        await keyless.app.inject({ method: 'PUT', url: `/api/modules/${STUB_MODULE_ID}`, payload: { cookies: '' } }),
      ];
      expect(saves.map((r): number => r.statusCode)).toEqual([200, 200, 200]);
      const settings = saves[1]?.json() as { proxy: { passState: string }; webhook: { secretState: string } };
      expect(settings.proxy.passState).toBe('unset');
      expect(settings.webhook.secretState).toBe('unset');
    } finally {
      await keyless.dispose();
    }
    fs.writeFileSync(keyFile, keyBackup, { mode: 0o600 });
    const restored = await bootRegistry(dataDir);
    try {
      expect(liveProxyPass(restored)).toBe('');
      expect(liveWebhookSecret(restored)).toBe('');
      const registry = restored.services.modules as unknown as { getCookies(id: string): string | undefined };
      expect(registry.getCookies(STUB_MODULE_ID)).toBe('');
    } finally {
      await restored.dispose();
    }
  });
});
