import type { LuaCookieJarPort } from '../contract.js';
import { NameValueMap } from './http-headers.js';

/**
 * Cookie jar + the shared-state port (DESIGN §5.3/§5.4): the per-object
 * cookie facade is backed by the module's shared cookie jar (one
 * host-side instance per module, `httpcookiemanager.pas` semantics) so
 * cookies persist across request-scoped HTTP objects; without a shared
 * port the jar is local to the object (unit-test mode).
 */

/**
 * Structural port implemented by the state service's `SharedCookieJar`
 * (engine/state/module-state.ts: get/set/remove/clear/addServerCookie/
 * size/snapshotSync) — the shim depends on this narrow interface, never
 * on the concrete service. Owned by the contract (LuaCookieJarPort) so
 * the LuaHost/LuaDispatcherShims boundary carries it; this alias keeps
 * the historical name working.
 */
export type CookieJarPort = LuaCookieJarPort;

/** Cookie name/value pairs of a jar snapshot (jar order). */
function jarPairs(jar: CookieJarPort): Array<[string, string]> {
  if (jar instanceof CookieJar) {
    return jar.entries();
  }
  const shared = jar as CookieJarPort & {
    snapshotSync?: () => { readonly entries: Readonly<Record<string, string>> };
    snapshot?: () => Record<string, string>;
  };
  if (shared.snapshotSync !== undefined) {
    return Object.entries(shared.snapshotSync().entries);
  }
  if (shared.snapshot !== undefined) {
    return Object.entries(shared.snapshot());
  }
  return [];
}

/** Local (non-shared) jar — the CookieJarPort fallback. */
export class CookieJar implements CookieJarPort {
  /** lower(name) → [written name, value]; first-written casing is kept. */
  private readonly jar = new Map<string, [string, string]>();

  get size(): number {
    return this.jar.size;
  }

  get(name: string): string {
    return this.jar.get(name.toLowerCase())?.[1] ?? '';
  }

  set(name: string, value: string): void {
    const key = name.toLowerCase();
    const existing = this.jar.get(key);
    if (existing !== undefined) {
      existing[1] = value;
      return;
    }
    this.jar.set(key, [name, value]);
  }

  remove(name: string): void {
    this.jar.delete(name.toLowerCase());
  }

  clear(): void {
    this.jar.clear();
  }

  addServerCookie(setCookie: string): void {
    const parsed = parseServerCookie(setCookie);
    if (parsed === undefined) {
      return;
    }
    if (parsed.deleted) {
      this.remove(parsed.name);
    } else {
      this.set(parsed.name, parsed.value);
    }
  }

  entries(): Array<[string, string]> {
    return [...this.jar.values()].map(([written, value]) => [written, value] as [string, string]);
  }

  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [written, value] of this.jar.values()) {
      out[written] = value;
    }
    return out;
  }
}

/**
 * What one engine-thread operation did to its module's cookie jar: the
 * final value of every name it wrote, and every name it deleted
 * (`RemoveCookies` / `ClearCookies` / `HTTP.ClearCookiesStorage`). The
 * main thread applies it to the §5.3 shared jar in completion order —
 * only names the op actually touched move, so a stale op can never
 * revert a cookie it did not write, and deletions are never lost.
 */
export interface CookieJarDelta {
  readonly set: ReadonlyArray<readonly [string, string]>;
  readonly removed: readonly string[];
}

/**
 * Worker-side replica of a module's shared jar that records its own
 * writes. `reseed` loads the shared jar as read at the START of an op
 * (so the op sends the current cookies, not a dispatch-time snapshot)
 * and forgets earlier changes; `takeDelta` hands the op's changes home.
 */
export class DeltaCookieJar extends CookieJar {
  /** lower(name) → [written name, value] (a write) | null (a deletion). */
  private readonly changes = new Map<string, readonly [string, string] | null>();

  constructor(seed: ReadonlyArray<readonly [string, string]> = []) {
    super();
    this.reseed(seed);
  }

  reseed(pairs: ReadonlyArray<readonly [string, string]>): void {
    super.clear();
    for (const [name, value] of pairs) {
      super.set(name, value);
    }
    this.changes.clear();
  }

  override set(name: string, value: string): void {
    super.set(name, value);
    this.changes.set(name.toLowerCase(), [name, value]);
  }

  override remove(name: string): void {
    super.remove(name);
    this.changes.set(name.toLowerCase(), null);
  }

  override clear(): void {
    for (const [name] of this.entries()) {
      this.changes.set(name.toLowerCase(), null);
    }
    super.clear();
  }

  takeDelta(): CookieJarDelta {
    const set: Array<readonly [string, string]> = [];
    const removed: string[] = [];
    for (const [key, change] of this.changes) {
      if (change === null) {
        removed.push(key);
      } else {
        set.push(change);
      }
    }
    this.changes.clear();
    return { set, removed };
  }
}

/**
 * One Set-Cookie line as the jar applies it. `deleted` = the site
 * deleted (or expired) the cookie, so it must never be sent again:
 * - `Max-Age<=0` or an `Expires` in the past — FMD2's cookie manager
 *   parses both into Persistent+Expires (httpcookiemanager.pas:146-155)
 *   and drops an expired cookie before building a request (:273-274);
 * - an empty value — synapse stores a response cookie with
 *   `FCookies.Values[sn] := sv` (synapse/httpsend.pas:793), and FPC's
 *   TStrings.SetValue deletes the entry when the value is ''. This is
 *   also the PHP deletion shape (`name=deleted; Max-Age=0`) plus the
 *   bare `name=` form.
 */
export function parseServerCookie(
  setCookie: string,
  now: number = Date.now(),
): { readonly name: string; readonly value: string; readonly deleted: boolean } | undefined {
  const pair = firstCookiePair(setCookie);
  if (pair === undefined) {
    return undefined;
  }
  const [name, value] = pair;
  let deleted = value === '';
  for (const attribute of setCookie.split(';').slice(1)) {
    const eq = attribute.indexOf('=');
    const key = (eq === -1 ? attribute : attribute.slice(0, eq)).trim().toLowerCase();
    const raw = eq === -1 ? '' : attribute.slice(eq + 1).trim();
    if (key === 'max-age') {
      const seconds = Number.parseInt(raw, 10);
      // FMD2 StrToIntDef(v, 0): a malformed Max-Age expires the cookie.
      if (!Number.isFinite(seconds) || seconds <= 0) {
        deleted = true;
      }
    } else if (key === 'expires') {
      const at = Date.parse(raw);
      if (Number.isFinite(at) && at <= now) {
        deleted = true;
      }
    }
  }
  return { name, value, deleted };
}

/**
 * First `name=value` pair of a Set-Cookie line (`ParseServerCookies`,
 * httpcookiemanager.pas: attributes after the first ';' are dropped).
 */
export function firstCookiePair(setCookie: string): [string, string] | undefined {
  const pair = setCookie.split(';')[0] ?? '';
  const eq = pair.indexOf('=');
  if (eq <= 0) {
    return undefined;
  }
  return [pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()];
}

/**
 * The object-level cookie store: jar (shared port or local) + the raw
 * '='-less lines `MergeCookies` appends (httpsendthread.pas:773-787).
 * All §5.4 cookie methods delegate here.
 */
export class CookieStore {
  private readonly rawLines: string[] = [];

  constructor(private readonly jar: CookieJarPort) {}

  /** Case-insensitive `Values[name]` get. */
  get(name: string): string {
    return this.jar.get(name);
  }

  /** Case-insensitive `Values[name]` set. */
  set(name: string, value: string): void {
    this.jar.set(name, value);
  }

  /** `name=value` lines (jar pairs in order, then bare merged lines). */
  lines(): string[] {
    return [...jarPairs(this.jar).map(([k, v]) => `${k}=${v}`), ...this.rawLines];
  }

  /** Indexed read `Cookies[i]` (0-based, TStrings.Strings). */
  lineAt(index: number): string {
    return this.lines()[index] ?? '';
  }

  count(): number {
    return this.lines().length;
  }

  /** `ClearCookies` (httpsendthread.pas:951-953). */
  clear(): void {
    this.jar.clear();
    this.rawLines.length = 0;
  }

  /** `GetCookies` (:758-768): `; `-joined lines. */
  getCookieString(): string {
    return this.lines().join('; ');
  }

  /** One Set-Cookie line into the jar (first pair wins). */
  addServerCookie(setCookie: string): void {
    this.jar.addServerCookie(setCookie);
  }

  /**
   * `MergeCookies` (:773-787): ';'-split; `name=value` pairs overwrite,
   * bare lines are appended once.
   */
  merge(cookieString: string): void {
    for (const part of cookieString.split(';')) {
      const s = part.trim();
      if (s === '') {
        continue;
      }
      const eq = s.indexOf('=');
      if (eq > 0) {
        this.set(s.slice(0, eq).trim(), s.slice(eq + 1).trim());
      } else if (!this.lines().includes(s)) {
        this.rawLines.push(s);
      }
    }
  }

  /**
   * `RemoveCookie` (:830-839): delete by name; empty name is a no-op.
   */
  remove(name: string): void {
    if (name === '') {
      return;
    }
    this.jar.remove(name);
    const i = this.rawLines.indexOf(name);
    if (i !== -1) {
      this.rawLines.splice(i, 1);
    }
  }

  /** `Cookie` request-header form — jar pairs only (`; `-joined). */
  requestHeader(): string {
    return jarPairs(this.jar).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  /** Feed one response's Set-Cookie headers (HTTPMethod :572-574). */
  feedResponseHeaders(headers: NameValueMap): void {
    for (const [name, value] of headers.entries()) {
      if (name.toLowerCase() !== 'set-cookie') {
        continue;
      }
      for (const line of value.split('\n')) {
        const trimmed = line.trim();
        if (trimmed !== '') {
          this.addServerCookie(trimmed);
        }
      }
    }
  }
}
