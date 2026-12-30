/**
 * Settings → Proxy (§9/§10, §5.4 SetProxy parity): the GLOBAL proxy
 * editor as an inline expandable box — most users never touch a
 * proxy, so the box renders COLLAPSED as a one-line header summary
 * ("Global proxy: none") + the browser sidecar badge; clicking the
 * header expands the box IN PLACE (accordion — no overlay, no
 * portal, no bottom sheet) to reveal the five-string editor (type
 * HTTP|SOCKS4|SOCKS5, host, port, user, pass) in the page flow. The
 * header is a button toggle carrying aria-expanded/aria-controls
 * (keyboard accessible — the same expand-in-place pattern as the
 * Browse filters toggle). The all-empty config is "no proxy"
 * (SetNoProxy); the §5.11 browser sidecar profile badge stays
 * visible at a glance.
 */
import { useState, type FormEvent, type ReactElement } from 'react';
import { ChevronDown, Globe } from 'lucide-react';
import { proxyUpdateFromView, useSettings, useUpdateProxy, type ProxySettingsUpdateT } from '../api/hooks';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/patterns/NativeSelect';
import { ErrorBanner } from '@/components/patterns/ErrorBanner';

const EMPTY_PROXY: ProxySettingsUpdateT = { type: '', host: '', port: '', user: '' };

export function ProxySettingsSection(): ReactElement {
  const settings = useSettings();
  const update = useUpdateProxy();
  const [draft, setDraft] = useState<ProxySettingsUpdateT | undefined>(undefined);
  const [open, setOpen] = useState(false);

  // The stored password is write-only: the editor never sees it. An
  // omitted `pass` keeps it (same host + user); typing replaces it.
  const stored = settings.data?.proxy;
  const current: ProxySettingsUpdateT = draft ?? (stored !== undefined ? proxyUpdateFromView(stored) : EMPTY_PROXY);
  // A sealed-but-unreadable password (story 49: its key is missing) is
  // STORED: leaving the field empty keeps it, exactly like a usable one.
  const passUnreadable: boolean = stored?.passState === 'sealed-unreadable';
  const passSet: boolean = (stored?.passSet ?? false) || passUnreadable;
  // An emptied field means "keep" (never a silent clear); clearing the
  // stored password is the explicit checkbox below.
  const [clearPass, setClearPass] = useState(false);
  const credentialMoved: boolean =
    passSet && stored !== undefined && (current.host !== stored.host || current.user !== stored.user);
  const browser = settings.data?.browser;

  const setType = (type: string): void => {
    // switching to "none" clears the whole config (SetNoProxy parity)
    setDraft(type === '' ? EMPTY_PROXY : { ...current, type: type as ProxySettingsUpdateT['type'] });
  };

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const { pass, ...rest } = current;
    const body: ProxySettingsUpdateT =
      pass !== undefined && pass !== '' ? { ...rest, pass } : clearPass ? { ...rest, pass: '' } : rest;
    update.mutate(body, {
      onSuccess: (): void => {
        setDraft(undefined);
        setClearPass(false);
      },
    });
  };

  const summary: string =
    current.type === '' ? 'none' : `${current.type} ${current.host}:${current.port}`;

  return (
    <section role="region" aria-label="Proxy settings" className="mb-6" data-testid="proxy-section">
      <div className="rounded-lg border bg-surface/40">
        <button
          type="button"
          id="global-proxy-header"
          data-testid="proxy-toggle"
          aria-expanded={open}
          aria-controls="global-proxy-editor"
          onClick={(): void => {
            setOpen((prev): boolean => !prev);
          }}
          className="flex w-full flex-wrap items-center gap-x-3 gap-y-2 rounded-lg px-4 py-3 text-left"
        >
          <Globe aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
          <span className="text-sm font-semibold">Global proxy</span>
          <span className="font-mono text-xs text-muted-foreground" data-testid="proxy-summary">
            {summary}
          </span>
          <span className="badge-list flex flex-wrap items-center gap-1">
            {browser?.enabled ? (
              <Badge
                variant="secondary"
                className="badge-capability"
                title={`Browser sidecar profile active: ${browser.url}; satisfied known-broken flags are flipped`}
              >
                browser sidecar: enabled
              </Badge>
            ) : (
              // D-27: "off" is the normal state, not an error — a neutral pill
              <Badge
                variant="outline"
                className="badge-broken"
                title="The browser profile is not active; browser-dependent sites stay known-broken"
              >
                browser sidecar: off
              </Badge>
            )}
          </span>
          <ChevronDown
            aria-hidden="true"
            className={`ml-auto size-4 shrink-0 text-muted-foreground transition-transform${open ? ' rotate-180' : ''}`}
          />
        </button>
        {open ? (
          <div id="global-proxy-editor" data-testid="proxy-editor" className="border-t px-4 pb-4">
            <p className="mb-3 mt-3 text-sm text-muted-foreground">
              Applies to every site without its own override (per-site overrides live in each
              site's Configure editor).
            </p>
            <form
              className="proxy-form grid max-w-md grid-cols-[max-content_1fr] content-center gap-x-4 gap-y-2"
              aria-label="Global proxy"
              onSubmit={submit}
            >
              <label htmlFor="proxy-type" className="text-sm font-medium leading-9">Type</label>
              <NativeSelect
                id="proxy-type"
                value={current.type}
                onChange={(e): void => {
                  setType(e.target.value);
                }}
              >
                <option value="">none</option>
                <option value="HTTP">HTTP</option>
                <option value="SOCKS4">SOCKS4</option>
                <option value="SOCKS5">SOCKS5</option>
              </NativeSelect>
              <label htmlFor="proxy-host" className="text-sm font-medium leading-9">Host</label>
              <Input
                id="proxy-host"
                value={current.host}
                disabled={current.type === ''}
                onChange={(e): void => {
                  setDraft({ ...current, host: e.target.value });
                }}
              />
              <label htmlFor="proxy-port" className="text-sm font-medium leading-9">Port</label>
              <Input
                id="proxy-port"
                value={current.port}
                disabled={current.type === ''}
                onChange={(e): void => {
                  setDraft({ ...current, port: e.target.value });
                }}
              />
              <label htmlFor="proxy-user" className="text-sm font-medium leading-9">User</label>
              <Input
                id="proxy-user"
                value={current.user}
                disabled={current.type === ''}
                onChange={(e): void => {
                  setDraft({ ...current, user: e.target.value });
                }}
              />
              <label htmlFor="proxy-pass" className="text-sm font-medium leading-9">Password</label>
              <Input
                id="proxy-pass"
                type="password"
                autoComplete="new-password"
                placeholder={passUnreadable ? 'stored but unreadable — leave empty to keep' : passSet ? 'stored — leave empty to keep' : ''}
                value={current.pass ?? ''}
                disabled={current.type === '' || clearPass}
                onChange={(e): void => {
                  setDraft({ ...current, pass: e.target.value });
                }}
              />
              {passSet ? (
                <label htmlFor="proxy-pass-clear" className="col-start-2 flex items-center gap-2 text-sm">
                  <input
                    id="proxy-pass-clear"
                    type="checkbox"
                    className="size-4 accent-(--primary)"
                    checked={clearPass}
                    onChange={(e): void => {
                      setClearPass(e.target.checked);
                      if (e.target.checked) {
                        setDraft({ ...current, pass: '' });
                      }
                    }}
                  />
                  Remove the stored password
                </label>
              ) : null}
              {passUnreadable ? (
                <p className="col-start-2 text-xs text-destructive" data-testid="proxy-pass-unreadable">
                  The stored password can&apos;t be read: the key that sealed it (FMD_WEB_SECRET or the data
                  dir&apos;s secret.key) is missing. The proxy runs without it. Restore the key to bring it back, or
                  enter a new password.
                </p>
              ) : null}
              {credentialMoved && (current.pass ?? '') === '' && !clearPass ? (
                <p className="col-start-2 text-xs text-muted-foreground" data-testid="proxy-pass-moved-hint">
                  A new host or user drops the stored password — enter it again to keep it.
                </p>
              ) : null}
              <div className="col-start-2 mt-2">
                <Button type="submit" size="sm" disabled={update.isPending || draft === undefined}>
                  {update.isPending ? 'Saving…' : 'Save proxy'}
                </Button>
              </div>
            </form>
            {update.isError ? <ErrorBanner error={update.error} /> : null}
            {update.isSuccess ? (
              <p role="status" aria-live="polite" className="pt-3 text-sm text-muted-foreground">
                Saved. Global proxy: {update.data.proxy.type === '' ? 'none' : `${update.data.proxy.type} ${update.data.proxy.host}:${update.data.proxy.port}`}
                . Sites use the global config unless they carry their own override.
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
