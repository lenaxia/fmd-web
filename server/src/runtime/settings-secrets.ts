/**
 * Settings secrets at rest (story 49, design note item 12 B, options 1 + 3):
 * the global proxy password, the per-module proxy password + cookie
 * string and the webhook signing secret live in app.db `app_settings`.
 * They are sealed with the accounts secret-box (`accounts/secret-box.ts`,
 * AES-256-GCM, `enc1.` envelope, HKDF key) before every write and opened
 * once at boot.
 *
 * Key precedence: a non-empty `FMD_WEB_SECRET` wins (the accounts key, so
 * one deployment secret covers both); without it the key is a generated
 * random key in `<dataDir>/secret.key` (0600). The file is created on
 * FIRST NEED only (the first secret to seal), atomically: written to a
 * private temp file and hard-linked into place, so two racing creators
 * can never clobber each other — the loser adopts the winner's key.
 *
 * Threat model (docs/RUNBOOK.md "Back up and restore"): the key file sits
 * next to app.db, so it protects a leaked app.db alone (a backup copy, a
 * `sqlite3` dump), not a leaked data dir. `FMD_WEB_SECRET` keeps the key
 * out of the data dir entirely.
 *
 * Legacy plaintext (every release before this one) is recognised by the
 * missing `enc1.` prefix and re-sealed in place by the boot migration —
 * idempotent, a sealed value is never sealed twice. A value sealed with
 * the key file stays readable after `FMD_WEB_SECRET` is set (the file is
 * tried as a fallback) and is re-sealed under the env secret.
 *
 * Key purpose: settings envelopes use their own HKDF labels
 * (SETTINGS_SECRET_PURPOSE, never the account-field key) and carry the
 * row key + field path as AAD, so no other envelope opens in their place.
 *
 * Failure state, never a crash: a value no candidate key opens (wrong or
 * rotated `FMD_WEB_SECRET`, deleted, foreign or malformed key file) is
 * reported per field (names only — never a value) and runs as unset; the
 * API reports it as `sealed-unreadable`. Its ORIGINAL envelope is carried
 * through every save that keeps the stored secret (see
 * {@link sealSecretFields}), so restoring the right key brings it back;
 * only a new value or an explicit clear replaces it.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { join } from 'node:path';
import {
  ACCOUNT_SECRET_PURPOSE,
  openSecret,
  sealSecret,
  SecretBoxError,
  SETTINGS_SECRET_PURPOSE,
  type SecretBoxOptions,
} from '../accounts/secret-box.js';

/** The generated key file name (in the data dir). */
export const SETTINGS_KEY_FILE = 'secret.key';
const KEY_FILE_PATTERN = /^[0-9a-f]{64}$/;
/**
 * A sealed envelope's exact shape (12-byte IV, 16-byte tag): a legacy
 * plaintext that merely starts with `enc1.` is still plaintext.
 */
const ENVELOPE_PATTERN = /^enc1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{22}$/;

/**
 * The additional authenticated data binding a settings envelope to its
 * row + field: an envelope copied into another field (or from the
 * accounts table) fails authentication.
 */
export function settingsSecretAad(rowKey: string, path: SecretFieldPath): string {
  return `fmd-web settings ${rowKey}:${path.join('.')}`;
}

/** Where the active sealing key comes from. */
export type SettingsKeySource = 'env' | 'keyfile';

/** One stored secret field's boot outcome. */
export type OpenedSecretStatus =
  /** Empty value: nothing stored, nothing to seal. */
  | 'empty'
  /** Opened with the active key — the row is already in its final form. */
  | 'sealed'
  /** Legacy plaintext (not an `enc1.` envelope) — needs the seal-in-place migration. */
  | 'legacy'
  /**
   * Opened with a non-current key — the key file while FMD_WEB_SECRET is
   * set, or the pre-separation shared accounts derivation — needs a re-seal.
   */
  | 'rekey'
  /** No candidate key opens it — treated as unset. */
  | 'unreadable';

export interface OpenedSecret {
  readonly value: string;
  readonly status: OpenedSecretStatus;
}

export interface SettingsSecretsOptions {
  readonly dataDir: string;
  /** `FMD_WEB_SECRET` (read per call; '' or undefined = not configured). */
  readonly envSecret: () => string | undefined;
  /**
   * Accept envelopes sealed with the ACCOUNTS derivation and no AAD (the
   * pre-review head of story 49, never released) and re-seal them. The
   * assembly turns this off once the data dir records the current format,
   * so an account envelope pasted into a settings field later never opens.
   */
  readonly acceptSharedAccountKey?: boolean;
}

/**
 * Seals and opens settings secret values (the persistence boundary only:
 * the in-memory settings and the engine always see plaintext).
 */
export class SettingsSecrets {
  private readonly keyPath: string;
  private cachedFileKey: string | undefined;

  public constructor(private readonly options: SettingsSecretsOptions) {
    this.keyPath = join(options.dataDir, SETTINGS_KEY_FILE);
  }

  /** The key file path (docs + tests). */
  public get keyFilePath(): string {
    return this.keyPath;
  }

  /** The source the NEXT seal uses. */
  public activeSource(): SettingsKeySource {
    return this.env() !== undefined ? 'env' : 'keyfile';
  }

  /**
   * Seal one plaintext value for `aad` (see {@link settingsSecretAad}).
   * '' stays '' (an unset secret has nothing to hide). Throws
   * {@link SecretBoxError} when no key can be obtained (unwritable data
   * dir, malformed key file).
   */
  public seal(plaintext: string, aad: string): string {
    if (plaintext === '') {
      return plaintext;
    }
    return sealSecret(plaintext, this.activeKey(), { purpose: SETTINGS_SECRET_PURPOSE, aad });
  }

  /** Open one stored value (see {@link OpenedSecretStatus}). Never throws. */
  public open(stored: string, aad: string): OpenedSecret {
    if (stored === '') {
      return { value: '', status: 'empty' };
    }
    if (!ENVELOPE_PATTERN.test(stored)) {
      return { value: stored, status: 'legacy' };
    }
    const current: SecretBoxOptions = { purpose: SETTINGS_SECRET_PURPOSE, aad };
    const env = this.env();
    const fileKey = this.readFileKey();
    const activeSecret = env ?? fileKey;
    const candidates: { secret: string; options: SecretBoxOptions; current: boolean }[] = [];
    for (const secret of [env, fileKey]) {
      if (secret !== undefined) {
        candidates.push({ secret, options: current, current: secret === activeSecret });
      }
    }
    if (this.options.acceptSharedAccountKey === true) {
      for (const secret of [env, fileKey]) {
        if (secret !== undefined) {
          candidates.push({ secret, options: { purpose: ACCOUNT_SECRET_PURPOSE }, current: false });
        }
      }
    }
    for (const candidate of candidates) {
      const opened = tryOpen(stored, candidate.secret, candidate.options);
      if (opened !== undefined) {
        return { value: opened, status: candidate.current ? 'sealed' : 'rekey' };
      }
    }
    return { value: '', status: 'unreadable' };
  }

  private env(): string | undefined {
    const value = this.options.envSecret();
    return value !== undefined && value !== '' ? value : undefined;
  }

  private activeKey(): string {
    return this.env() ?? this.fileKeyCreatingOnce();
  }

  /** The existing key file's key, or undefined when absent/unreadable. */
  private readFileKey(): string | undefined {
    if (this.cachedFileKey !== undefined) {
      return this.cachedFileKey;
    }
    try {
      return this.loadKeyFile();
    } catch {
      return undefined;
    }
  }

  private loadKeyFile(): string {
    const raw = fs.readFileSync(this.keyPath, 'utf8').trim();
    if (!KEY_FILE_PATTERN.test(raw)) {
      throw new SecretBoxError(`${SETTINGS_KEY_FILE} is malformed (expected 64 hex characters); refusing to replace it`);
    }
    // A restored copy may have lost its mode bits — tighten, never loosen.
    if ((fs.statSync(this.keyPath).mode & 0o077) !== 0) {
      fs.chmodSync(this.keyPath, 0o600);
    }
    this.cachedFileKey = raw;
    return raw;
  }

  private fileKeyCreatingOnce(): string {
    if (this.cachedFileKey !== undefined) {
      return this.cachedFileKey;
    }
    if (fs.existsSync(this.keyPath)) {
      return this.loadKeyFile();
    }
    const key = randomBytes(32).toString('hex');
    const temp = `${this.keyPath}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(this.options.dataDir, { recursive: true });
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        fs.fchmodSync(fd, 0o600);
        fs.writeSync(fd, `${key}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      try {
        // link() never replaces an existing file: a concurrent creator wins.
        fs.linkSync(temp, this.keyPath);
        fsyncDir(this.options.dataDir);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err;
        }
        return this.loadKeyFile();
      }
    } catch (err: unknown) {
      if (err instanceof SecretBoxError) {
        throw err;
      }
      throw new SecretBoxError(
        `cannot create ${SETTINGS_KEY_FILE} in the data dir (${(err as NodeJS.ErrnoException).code ?? 'error'}); set FMD_WEB_SECRET or fix the data dir permissions`,
      );
    } finally {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // nothing was created
      }
    }
    this.cachedFileKey = key;
    return key;
  }
}

/** Persist a new directory entry (the key must survive a power loss). */
function fsyncDir(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch {
    // best effort: some filesystems refuse a directory fsync
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function tryOpen(envelope: string, secret: string, options: SecretBoxOptions): string | undefined {
  try {
    return openSecret(envelope, secret, options);
  } catch (err: unknown) {
    if (err instanceof SecretBoxError) {
      return undefined;
    }
    throw err;
  }
}

/** A JSON path into a settings row (object keys only). */
export type SecretFieldPath = readonly string[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapAt(row: unknown, path: SecretFieldPath, fn: (value: string) => string): unknown {
  if (path.length === 0) {
    return typeof row === 'string' ? fn(row) : row;
  }
  if (!isRecord(row)) {
    return row;
  }
  const [head, ...rest] = path as [string, ...string[]];
  if (!(head in row)) {
    return row;
  }
  return { ...row, [head]: mapAt(row[head], rest, fn) };
}

/**
 * Seal every string at `paths` of the `rowKey` row (missing paths are left
 * alone). `preserved(path)` returns the ORIGINAL envelope of a field that
 * was unreadable at boot and that no save has replaced since: its empty
 * in-memory value is written back as that envelope, so restoring the
 * right key still brings the secret back.
 */
export function sealSecretFields(
  row: unknown,
  rowKey: string,
  paths: readonly SecretFieldPath[],
  secrets: SettingsSecrets,
  preserved: (path: SecretFieldPath) => string | undefined = (): undefined => undefined,
): unknown {
  let out = row;
  for (const path of paths) {
    out = mapAt(out, path, (value): string => {
      const keep = value === '' ? preserved(path) : undefined;
      return keep ?? secrets.seal(value, settingsSecretAad(rowKey, path));
    });
  }
  return out;
}

/** A stored field no candidate key opened. */
export interface UnreadableSecretField {
  readonly path: SecretFieldPath;
  /** The untouched stored envelope (carried through later saves). */
  readonly envelope: string;
}

export interface OpenedSecretFields {
  /** The row with plaintext values (unreadable ones blanked) — the seed. */
  readonly row: unknown;
  /**
   * The row to write back when legacy plaintext or non-current envelopes
   * were found (sealed under the current key; unreadable values keep
   * their original envelope); undefined = the stored row is already final.
   */
  readonly migrated: unknown;
  /** True when legacy PLAINTEXT was found (its old bytes must be scrubbed). */
  readonly hadPlaintext: boolean;
  /** Fields no key opened (paths only, never values). */
  readonly unreadable: readonly UnreadableSecretField[];
  /** A migration was needed but no sealing key could be obtained. */
  readonly sealError?: string;
}

/**
 * Open every string at `paths` of the `rowKey` row (see
 * {@link OpenedSecretStatus}) and compute the seal-in-place migration.
 * Never throws.
 */
export function openSecretFields(
  row: unknown,
  rowKey: string,
  paths: readonly SecretFieldPath[],
  secrets: SettingsSecrets,
): OpenedSecretFields {
  let seed = row;
  let hadPlaintext = false;
  const unreadable: UnreadableSecretField[] = [];
  const toReseal = new Map<string, string>();
  for (const path of paths) {
    seed = mapAt(seed, path, (stored): string => {
      const result = secrets.open(stored, settingsSecretAad(rowKey, path));
      if (result.status === 'legacy' || result.status === 'rekey') {
        toReseal.set(path.join('\0'), result.value);
        hadPlaintext ||= result.status === 'legacy';
      } else if (result.status === 'unreadable') {
        unreadable.push({ path, envelope: stored });
      }
      return result.value;
    });
  }
  if (toReseal.size === 0) {
    return { row: seed, migrated: undefined, hadPlaintext, unreadable };
  }
  try {
    let persisted = row;
    for (const path of paths) {
      persisted = mapAt(persisted, path, (stored): string => {
        const plaintext = toReseal.get(path.join('\0'));
        return plaintext !== undefined ? secrets.seal(plaintext, settingsSecretAad(rowKey, path)) : stored;
      });
    }
    return { row: seed, migrated: persisted, hadPlaintext, unreadable };
  } catch (err: unknown) {
    if (!(err instanceof SecretBoxError)) {
      throw err;
    }
    return { row: seed, migrated: undefined, hadPlaintext, unreadable, sealError: err.message };
  }
}
