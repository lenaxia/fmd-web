import type { LuaModuleDescriptor, ModuleOptionDescriptor } from '../contract.js';
import { toBool, toInteger, toStr } from './base-globals.js';
import type { FacadeBridge, FacadeSpec } from './facade.js';
import { textLines } from './tstrings.js';
import { makeStorageSpec, TStringsStorageStrings, type StorageStrings } from './storage.js';
import { CookieJar, type CookieJarPort } from '../shims/http-cookies.js';

/**
 * The `NewWebsiteModule()` object surface (§5.1,
 * `LuaWebsiteModules.pas:991-1039` + registration table :954-985):
 * typed identity/props, event-name string props, options API with combobox
 * INDEX semantics, Storage facade, Account (only when AccountSupport=true),
 * case-sensitive keys, unknown keys silently no-op.
 */

type OptionValue = boolean | string | number;

export interface OptionBacking {
  readonly kind: 'checkbox' | 'edit' | 'spinedit' | 'combobox';
  readonly caption: string;
  defaultValue: OptionValue;
  readonly items: readonly string[] | undefined;
}

const EVENT_PROP_PREFIX = 'On';

/** The stored operator value of one option, when it fits the option's kind. */
function storedOptionValue(
  option: ModuleOptionDescriptor,
  value: OptionValue | undefined,
): OptionValue | undefined {
  switch (option.kind) {
    case 'checkbox':
      return typeof value === 'boolean' ? value : undefined;
    case 'edit':
      return typeof value === 'string' ? value : undefined;
    case 'spinedit':
      return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
    case 'combobox':
      return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < (option.items?.length ?? 0)
        ? value
        : undefined;
  }
}

/**
 * The descriptor as the module sees it at run time: FMD2's
 * `MODULE.GetOption` returns the option's CURRENT value — the one the
 * user set in the website options, loaded from modules.json — not the
 * AddOption* default (LuaWebsiteModules.pas:921-950). `values` are the
 * operator's stored options (PUT /api/modules/:id); a value whose type
 * or combobox index no longer fits the module's option (the module
 * changed upstream) leaves the default in place.
 */
export function withOptionValues(
  descriptor: LuaModuleDescriptor,
  values: Readonly<Record<string, OptionValue>> | undefined,
): LuaModuleDescriptor {
  if (values === undefined || Object.keys(values).length === 0) {
    return descriptor;
  }
  let changed = false;
  const options = descriptor.options.map((option): ModuleOptionDescriptor => {
    const stored = Object.hasOwn(values, option.name) ? storedOptionValue(option, values[option.name]) : undefined;
    if (stored === undefined || stored === option.defaultValue) {
      return option;
    }
    changed = true;
    return { ...option, defaultValue: stored };
  });
  return changed ? { ...descriptor, options } : descriptor;
}
const EVENT_NAMES: readonly string[] = [
  'BeforeUpdateList',
  'AfterUpdateList',
  'GetDirectoryPageNumber',
  'GetNameAndLink',
  'GetInfo',
  'TaskStart',
  'GetPageNumber',
  'GetImageURL',
  'BeforeDownloadImage',
  'DownloadImage',
  'SaveImage',
  'AfterImageSaved',
  'Login',
  'AccountState',
  'CheckSite',
];

export class ModuleBacking {
  id = '';
  name = '';
  rootURL = '';
  category = '';
  lastUpdated = '';
  accountSupport = false;

  maxTaskLimit = 0;
  maxThreadPerTaskLimit = 0;
  maxConnectionLimit = 0;
  activeTaskCount = 0;
  activeConnectionCount = 0;
  currentDirectoryIndex = 0;
  tag = 0;
  totalDirectory = 0;

  sortedList = false;
  informationAvailable = false;
  favoriteAvailable = false;
  dynamicPageLink = false;

  readonly options = new Map<string, OptionBacking>();
  readonly eventHandlers: Record<string, string> = {};

  /**
   * §5.3: Storage rides the shared state service — the SAME StorageStrings
   * across engines/workers for a module id. Modules without a service (the
   * Init pass / tests) get a private instance with the TStringsStorage
   * defaults.
   */
  storage: StorageStrings;

  accountEnabled = false;
  accountUsername = '';
  accountPassword = '';
  accountStatus = 0; // asUnknown
  accountCookies = '';

  /**
   * The module CookieManager store (FMD2 `Module.CookieManager`,
   * LuaWebsiteModules.pas:888-919 + httpcookiemanager.pas): the §5.3
   * per-module shared cookie jar when a state service is wired —
   * AddServerCookies writes here, GetServerCookies/RemoveCookies/
   * ClearCookies read/clear here, and the same jar backs every HTTP
   * object of the module (request injection: the jar's pairs ride the
   * outgoing `Cookie` header). Without a shared port the methods run on
   * a private local jar — never silent no-ops (audit F-2). Persistence
   * rides module_state via the state service (`persistState` merges the
   * jar into the persisted cookies text; seedFromPersistence loads it
   * back).
   */
  readonly cookies: CookieJarPort;

  constructor(storage?: StorageStrings, cookies?: CookieJarPort) {
    this.storage = storage ?? new TStringsStorageStrings();
    this.cookies = cookies ?? new CookieJar();
  }

  /** Build the Lua facade spec backed by this registration. */
  spec(bridge: FacadeBridge): FacadeSpec {
    const storageFacadeId = bridge.create('', makeStorageSpec(bridge, this.storage));

    let accountFacadeId: number | undefined;
    const guardianFacadeId = bridge.create('', { get: () => undefined, set: () => undefined });

    const methods: Record<string, (...args: unknown[]) => unknown> = {
      AddOptionCheckBox: (name: unknown, caption: unknown, def: unknown) => {
        this.setOption(
          toStr(name),
          { kind: 'checkbox', caption: toStr(caption), defaultValue: toBool(def), items: undefined },
        );
        return undefined;
      },
      AddOptionEdit: (name: unknown, caption: unknown, def: unknown) => {
        this.setOption(toStr(name), { kind: 'edit', caption: toStr(caption), defaultValue: toStr(def), items: undefined });
        return undefined;
      },
      AddOptionSpinEdit: (name: unknown, caption: unknown, def: unknown) => {
        this.setOption(
          toStr(name),
          { kind: 'spinedit', caption: toStr(caption), defaultValue: toInteger(def), items: undefined },
        );
        return undefined;
      },
      AddOptionComboBox: (name: unknown, caption: unknown, items: unknown, def: unknown) => {
        // combobox stores the selected INDEX; items are split like FMD2's
        // `Items.Text := AItems` (frmWebsiteOptionCustom.pas:411)
        this.setOption(toStr(name), {
          kind: 'combobox',
          caption: toStr(caption),
          defaultValue: toInteger(def),
          items: textLines(toStr(items)),
        });
        return undefined;
      },
      AddServerCookies: (text: unknown) => {
        addModuleServerCookies(this.cookies, toStr(text));
        return undefined;
      },
      GetServerCookies: (name: unknown) => {
        const key = toStr(name);
        // '' = the whole store as '; '-joined `name=value` pairs — the
        // shape MODULE.Account.Cookies carries (Madokami round-trip).
        return key === '' ? moduleCookieText(this.cookies) : this.cookies.get(key);
      },
      RemoveCookies: (nameOrList: unknown) => {
        removeModuleCookies(this.cookies, nameOrList);
        return undefined;
      },
      ClearCookies: () => {
        this.cookies.clear();
        return undefined;
      },
      GetOption: (name: unknown) => {
        const option = this.options.get(toStr(name));
        return option === undefined ? undefined : option.defaultValue;
      },
    };

    return {
      get: (key) => {
        if (typeof key === 'number') {
          return undefined;
        }
        switch (key) {
          case 'ID':
            return this.id;
          case 'Name':
            return this.name;
          case 'RootURL':
            return this.rootURL;
          case 'Category':
            return this.category;
          case 'LastUpdated':
            return this.lastUpdated;
          case 'MaxTaskLimit':
            return this.maxTaskLimit;
          case 'MaxThreadPerTaskLimit':
            return this.maxThreadPerTaskLimit;
          case 'MaxConnectionLimit':
            return this.maxConnectionLimit;
          case 'ActiveTaskCount':
            return this.activeTaskCount;
          case 'ActiveConnectionCount':
            return this.activeConnectionCount;
          case 'CurrentDirectoryIndex':
            return this.currentDirectoryIndex;
          case 'Tag':
            return this.tag;
          case 'TotalDirectory':
            return this.totalDirectory;
          case 'SortedList':
            return this.sortedList;
          case 'InformationAvailable':
            return this.informationAvailable;
          case 'FavoriteAvailable':
            return this.favoriteAvailable;
          case 'DynamicPageLink':
            return this.dynamicPageLink;
          case 'AccountSupport':
            return this.accountSupport;
          default:
            break;
        }
        if (isEventProp(key)) {
          return this.eventHandlers[key.slice(EVENT_PROP_PREFIX.length)] ?? '';
        }
        const method = methods[key];
        if (method !== undefined) {
          return method;
        }
        return undefined; // unknown key: silent no-op (LuaClass.pas:94-169)
      },
      set: (key, value) => {
        if (typeof key !== 'string') {
          return;
        }
        switch (key) {
          case 'ID':
            this.id = toStr(value);
            return;
          case 'Name':
            this.name = toStr(value);
            return;
          case 'RootURL':
            this.rootURL = toStr(value);
            return;
          case 'Category':
            this.category = toStr(value);
            return;
          case 'LastUpdated':
            this.lastUpdated = toStr(value);
            return;
          case 'MaxTaskLimit':
            this.maxTaskLimit = toInteger(value);
            return;
          case 'MaxThreadPerTaskLimit':
            this.maxThreadPerTaskLimit = toInteger(value);
            return;
          case 'MaxConnectionLimit':
            this.maxConnectionLimit = toInteger(value);
            return;
          case 'ActiveTaskCount':
            this.activeTaskCount = toInteger(value);
            return;
          case 'ActiveConnectionCount':
            this.activeConnectionCount = toInteger(value);
            return;
          case 'CurrentDirectoryIndex':
            this.currentDirectoryIndex = toInteger(value);
            return;
          case 'Tag':
            this.tag = toInteger(value);
            return;
          case 'TotalDirectory':
            this.totalDirectory = toInteger(value);
            return;
          case 'SortedList':
            this.sortedList = toBool(value);
            return;
          case 'InformationAvailable':
            this.informationAvailable = toBool(value);
            return;
          case 'FavoriteAvailable':
            this.favoriteAvailable = toBool(value);
            return;
          case 'DynamicPageLink':
            this.dynamicPageLink = toBool(value);
            return;
          case 'AccountSupport':
            this.accountSupport = toBool(value);
            return;
          default:
            break;
        }
        if (isEventProp(key)) {
          // event binding mechanism: handler name string (§5.1)
          this.eventHandlers[key.slice(EVENT_PROP_PREFIX.length)] = toStr(value);
        }
        // unknown keys: silent no-op
      },
      sub: (key) => {
        if (key === 'Storage') {
          return storageFacadeId;
        }
        if (key === 'Guardian') {
          return guardianFacadeId;
        }
        if (key === 'Account') {
          // Account object exists only when AccountSupport=true
          // (LuaWebsiteModules.pas:1035-1036)
          if (!this.accountSupport) {
            return undefined;
          }
          if (accountFacadeId === undefined) {
            accountFacadeId = bridge.create('', {
              get: (k) => {
                if (k === 'Enabled') {
                  return this.accountEnabled;
                }
                if (k === 'Username') {
                  return this.accountUsername;
                }
                if (k === 'Password') {
                  return this.accountPassword;
                }
                if (k === 'Status') {
                  return this.accountStatus;
                }
                if (k === 'Cookies') {
                  return this.accountCookies;
                }
                return undefined;
              },
              set: (k, v) => {
                if (k === 'Enabled') {
                  this.accountEnabled = toBool(v);
                } else if (k === 'Username') {
                  this.accountUsername = toStr(v);
                } else if (k === 'Password') {
                  this.accountPassword = toStr(v);
                } else if (k === 'Status') {
                  this.accountStatus = toInteger(v);
                } else if (k === 'Cookies') {
                  // lua_tolstring coercion (audit F-2): FMD2's string
                  // property setter reads the value with luaToString —
                  // numbers/strings convert, everything else (e.g. the
                  // HTTP.Cookies TStrings OBJECT Madokami.lua:74 assigns)
                  // reads as '' there. Mirror that instead of
                  // '[object Object]'.
                  this.accountCookies =
                    typeof v === 'string' || typeof v === 'number' ? String(v) : '';
                }
              },
            });
          }
          return accountFacadeId;
        }
        return undefined;
      },
    };
  }

  /** Duplicate option names replace their entry (Options dupIgnore). */
  private setOption(name: string, backing: OptionBacking): void {
    if (name === '') {
      return;
    }
    this.options.set(name, backing);
  }

  /** Rebuild an event-time MODULE backing from an Init-pass descriptor. */
  /**
   * Rebuild an event-time MODULE backing from an Init-pass descriptor.
   * `account` seeds host-level account credentials (§5.2: the account is
   * reached only as MODULE.Account — there is no ACCOUNT global).
   */
  static fromDescriptor(
    descriptor: LuaModuleDescriptor,
    account?: {
      readonly enabled: boolean;
      readonly username: string;
      readonly password: string;
      readonly cookies?: string;
      readonly status?: number;
    },
    storage?: StorageStrings,
    cookies?: CookieJarPort,
  ): ModuleBacking {
    const backing = new ModuleBacking(storage, cookies);
    backing.id = descriptor.id;
    backing.name = descriptor.name;
    backing.rootURL = descriptor.rootURL;
    backing.category = descriptor.category;
    backing.accountSupport = descriptor.accountSupport;
    backing.totalDirectory = descriptor.totalDirectory ?? 0;
    if (account !== undefined) {
      backing.accountEnabled = account.enabled;
      backing.accountUsername = account.username;
      backing.accountPassword = account.password;
      // Prior-session state (FMD2 loads Account.Cookies/Status from
      // modules.json; asChecking does not survive a reload — FMD2 resets
      // it to asUnknown after LoadFromFile, WebsiteModules.pas:611-613).
      const seededStatus = account.status ?? 0;
      backing.accountStatus = (seededStatus === 1 ? 0 : seededStatus) as typeof backing.accountStatus;
      backing.accountCookies = account.cookies ?? '';
    }
    for (const option of descriptor.options) {
      backing.options.set(option.name, {
        kind: option.kind,
        caption: option.caption,
        defaultValue: option.defaultValue,
        items: option.items,
      });
    }
    for (const [event, handler] of Object.entries(descriptor.eventHandlers)) {
      backing.eventHandlers[`On${event}`] = handler;
    }
    return backing;
  }

  /** Typed projection (§5.1) — registrations missing ID/Name are dropped by the registry. */
  toDescriptor(sourceFile: string): LuaModuleDescriptor {
    const options: ModuleOptionDescriptor[] = [];
    for (const [name, option] of this.options) {
      const descriptor: ModuleOptionDescriptor =
        option.items !== undefined
          ? { name, caption: option.caption, kind: option.kind, defaultValue: option.defaultValue, items: option.items }
          : { name, caption: option.caption, kind: option.kind, defaultValue: option.defaultValue };
      options.push(descriptor);
    }
    const eventHandlers: Record<string, string> = {};
    for (const [prop, handler] of Object.entries(this.eventHandlers)) {
      if (handler !== '') {
        eventHandlers[stripOnPrefix(prop)] = handler;
      }
    }
    return {
      id: this.id,
      name: this.name,
      rootURL: this.rootURL,
      category: this.category,
      accountSupport: this.accountSupport,
      totalDirectory: this.totalDirectory,
      // present only when the module declared one (0 = FMD2 "no limit")
      ...(this.maxConnectionLimit > 0 ? { maxConnectionLimit: this.maxConnectionLimit } : {}),
      ...(this.maxThreadPerTaskLimit > 0 ? { maxThreadPerTaskLimit: this.maxThreadPerTaskLimit } : {}),
      options,
      eventHandlers,
      sourceFile,
    };
  }
}

function stripOnPrefix(prop: string): string {
  return prop.startsWith(EVENT_PROP_PREFIX) ? prop.slice(EVENT_PROP_PREFIX.length) : prop;
}

/**
 * `MODULE.AddServerCookies(text)` (audit F-2, LuaWebsiteModules.pas:888-895
 * + httpcookiemanager.pas AddServerCookies/InternalAddServerCookie):
 * newline-split (FMD2 splits #10); per line, the cookie is the FIRST
 * `name=value` pair and cookie attributes (`Path=`, `Expires=`, `Secure`,
 * …) are dropped — exactly the Set-Cookie parse. Contract moduleSurface
 * note3: the '; '-joined form MODULE.Account.Cookies carries
 * (`HTTP.Cookies`) is accepted too — non-attribute `name=value` segments
 * after the first pair join the store (Madokami auth parity; a real
 * Set-Cookie line still yields exactly its first pair because its
 * trailing segments are all attributes).
 */
const COOKIE_ATTRIBUTE_NAMES = new Set([
  'path',
  'domain',
  'expires',
  'max-age',
  'secure',
  'httponly',
  'samesite',
]);

export function addModuleServerCookies(jar: CookieJarPort, text: string): void {
  const trimmed = text.trim();
  if (trimmed === '') {
    return;
  }
  for (const line of trimmed.split(/\r?\n/)) {
    let firstPairTaken = false;
    for (const segment of line.split(';')) {
      const item = segment.trim();
      if (item === '') {
        continue;
      }
      const eq = item.indexOf('=');
      if (eq <= 0) {
        continue; // flag-only attribute (`Secure`) or junk — not a pair
      }
      const name = item.slice(0, eq).trim();
      // The FIRST pair of a line is THE cookie (FMD2 InternalAddServer
      // Cookie); later segments join only when they are real pairs, not
      // Set-Cookie attributes (contract moduleSurface note3).
      if (firstPairTaken && COOKIE_ATTRIBUTE_NAMES.has(name.toLowerCase())) {
        continue;
      }
      jar.set(name, item.slice(eq + 1).trim());
      firstPairTaken = true;
    }
  }
}

/**
 * `MODULE.RemoveCookies(nameOrList)` (LuaWebsiteModules.pas:906-913):
 * a name (case-insensitive, FMD2 SameText) removes that cookie; a list
 * removes each; absent/'' removes ALL of the module's server cookies —
 * the per-module store IS the domain scope (`SoftKomik.lua:135` calls it
 * with no arguments to log out).
 */
export function removeModuleCookies(jar: CookieJarPort, nameOrList: unknown): void {
  if (nameOrList === undefined || nameOrList === null) {
    jar.clear();
    return;
  }
  if (Array.isArray(nameOrList)) {
    for (const item of nameOrList) {
      if (typeof item === 'string') {
        jar.remove(item);
      }
    }
    return;
  }
  const name = toStr(nameOrList);
  if (name === '') {
    jar.clear();
    return;
  }
  jar.remove(name);
}

/** `; `-joined `name=value` pairs of the module store (Account.Cookies form). */
export function moduleCookieText(jar: CookieJarPort): string {
  if (jar instanceof CookieJar) {
    return jar.entries().map(([k, v]) => `${k}=${v}`).join('; ');
  }
  const shared = jar as CookieJarPort & {
    snapshotSync?: () => { readonly entries: Readonly<Record<string, string>> };
    snapshot?: () => Record<string, string>;
  };
  if (shared.snapshotSync !== undefined) {
    return Object.entries(shared.snapshotSync().entries)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
  if (shared.snapshot !== undefined) {
    return Object.entries(shared.snapshot())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
  return '';
}

/** 'OnGetInfo' etc. — the binding-mechanism string props (§5.1). */
function isEventProp(key: string): boolean {
  return key.startsWith(EVENT_PROP_PREFIX) && EVENT_NAMES.includes(key.slice(EVENT_PROP_PREFIX.length));
}
