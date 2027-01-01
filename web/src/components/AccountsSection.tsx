/**
 * AccountsSection (§8.6/D4 — FMD2 frmAccountManager adaptation): one
 * AccountCard per AccountSupport site. FMD2's grid of site rows maps
 * onto cards: username/password (masked, show toggle — the password is
 * write-only server-side, so the field starts EMPTY on every load and
 * Save PUTs only what was typed; omitted credential fields keep the
 * sealed stored values), Remove (DELETE), and 'Check login' (POST
 * /login runs the module's real OnLogin — the returned §5.2 account
 * status renders as a badge: asValid/asInvalid/asUnknown/asChecking).
 * The cookies editor is a link-OUT to the existing per-module cookies
 * form in the module list (§5.3 module_state — one cookie home).
 */
import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { Eye, EyeOff, KeyRound, LogIn, Trash2 } from 'lucide-react';
import {
  useAccounts,
  useCheckAccountLogin,
  useRemoveAccount,
  useUpsertAccount,
  type AccountStatusT,
  type ModuleSummaryT,
} from '../api/hooks';
import { cn } from 'cn';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { EmptyState } from '@/components/patterns/EmptyState';
import { ErrorBanner } from '@/components/patterns/ErrorBanner';
import { adultLastRank } from '../state/module-facets';
import { MOBILE_QUERY } from '@/components/patterns/MobileDisclosure';
import { useMediaQuery } from '@/state/use-media-query';

/** §5.2 account-status badge (frmAccountManager state captions). */
function AccountStatusBadge(props: { status: AccountStatusT | undefined }): ReactElement | null {
  if (props.status === undefined) {
    return null;
  }
  const tone: 'default' | 'secondary' | 'destructive' | 'outline' =
    props.status === 'asValid'
      ? 'default'
      : props.status === 'asInvalid'
        ? 'destructive'
        : props.status === 'asChecking'
          ? 'outline'
          : 'secondary';
  const caption: string =
    props.status === 'asValid'
      ? 'Login valid'
      : props.status === 'asInvalid'
        ? 'Login invalid'
        : props.status === 'asChecking'
          ? 'Checking…'
          : 'Unknown';
  return (
    <Badge variant={tone} data-status={props.status} data-testid={`account-status-${props.status}`}>
      {caption}
    </Badge>
  );
}

const TOUCH = 'md:pointer-coarse:min-h-touch-target md:pointer-coarse:min-w-touch-target';

function AccountCard(props: {
  readonly module: ModuleSummaryT;
  readonly stored?: { readonly username: string; readonly status: AccountStatusT };
  readonly onOpenCookies: (moduleId: string) => void;
  /** Story 56: start as a one-line row (phones, no stored account). */
  readonly startCollapsed?: boolean;
}): ReactElement {
  const { module, stored } = props;
  const upsert = useUpsertAccount();
  const remove = useRemoveAccount();
  const check = useCheckAccountLogin();
  const [expanded, setExpanded] = useState(false);
  useEffect((): void => {
    // The tapped "Add account" button is gone once the form opens:
    // focus lands on the form's first field, never on <body>.
    if (expanded) {
      document.getElementById(`account-username-${module.id}`)?.focus();
    }
  }, [expanded, module.id]);

  const [username, setUsername] = useState(stored?.username ?? '');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const status: AccountStatusT | undefined = check.data?.account.status ?? stored?.status;

  const save = (): void => {
    upsert.mutate({
      moduleId: module.id,
      username: username.trim() === '' ? (stored?.username ?? '') : username.trim(),
      ...(password !== '' ? { password } : {}),
    });
    setPassword('');
  };

  if (props.startCollapsed === true && !expanded) {
    // Story 56 (progressive disclosure): a site with no stored account
    // is one line until the user decides to add one — two dozen open
    // login forms made Accounts alone 6,700 px tall on a phone.
    return (
      <div
        role="group"
        className="account-card flex items-center gap-2 rounded-lg border bg-surface/40 px-4 py-1"
        aria-label={`Account for ${module.name}`}
        data-module-id={module.id}
        data-collapsed="true"
      >
        <KeyRound aria-hidden="true" className="size-4 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{module.name}</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-expanded={false}
          // WCAG 2.5.3 label in name: the accessible name STARTS with
          // the visible words ("Add account"), then names the site.
          aria-label={`Add account for ${module.name}`}
          onClick={(): void => {
            setExpanded(true);
          }}
        >
          Add account
        </Button>
      </div>
    );
  }

  // Story 82 follow-up (PR #76 review): the primitives' `max-md:` touch
  // floor is keyed on width, so a phone held sideways (>= md, coarse
  // pointer) got the desktop sizes here (Save 32 px, Cookies… 28 px).
  // TOUCH below lifts every control of the form (and the section's
  // "Show all" expander) to the 44 px token on a coarse pointer from md
  // up; a fine pointer keeps desktop density.
  return (
    <form
      className="account-card flex flex-col gap-2 rounded-lg border bg-surface/40 p-4"
      aria-label={`Account for ${module.name}`}
      data-module-id={module.id}
      onSubmit={(event: FormEvent<HTMLFormElement>): void => {
        event.preventDefault();
        save();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <KeyRound aria-hidden="true" className="size-4 text-muted-foreground" />
        <span className="text-sm font-medium">{module.name}</span>
        <AccountStatusBadge status={status} />
        {upsert.isSuccess ? (
          <span role="status" className="text-xs text-muted-foreground">
            Saved
          </span>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={`account-username-${module.id}`} className="sr-only">
          Username for {module.name}
        </label>
        <Input
          id={`account-username-${module.id}`}
          className="w-44 md:pointer-coarse:h-touch-target"
          autoComplete="off"
          placeholder="username"
          value={username}
          onChange={(e): void => {
            setUsername(e.target.value);
          }}
        />
        <label htmlFor={`account-password-${module.id}`} className="sr-only">
          Password for {module.name}
        </label>
        <div className="relative">
          <Input
            id={`account-password-${module.id}`}
            className="w-44 pr-9 max-md:pr-11 md:pointer-coarse:h-touch-target md:pointer-coarse:pr-11"
            type={showPassword ? 'text' : 'password'}
            autoComplete="new-password"
            placeholder={stored !== undefined ? 'password (unchanged)' : 'password'}
            value={password}
            onChange={(e): void => {
              setPassword(e.target.value);
            }}
          />
          <button
            type="button"
            aria-label={showPassword ? `Hide password for ${module.name}` : `Show password for ${module.name}`}
            aria-pressed={showPassword}
            className="absolute inset-y-0 right-0 flex w-9 max-md:w-11 md:pointer-coarse:w-11 items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
            onClick={(): void => {
              setShowPassword((prev) => !prev);
            }}
          >
            {showPassword ? <EyeOff aria-hidden="true" className="size-4" /> : <Eye aria-hidden="true" className="size-4" />}
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" className={TOUCH} disabled={upsert.isPending || (username.trim() === '' && stored === undefined)}>
          Save
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={TOUCH}
          disabled={check.isPending || (stored === undefined && upsert.data === undefined)}
          onClick={(): void => {
            check.mutate(module.id);
          }}
        >
          <LogIn aria-hidden="true" />
          {check.isPending ? 'Checking…' : 'Check login'}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={cn('h-7', TOUCH)}
          onClick={(): void => {
            props.onOpenCookies(module.id);
          }}
        >
          Cookies…
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn('ml-auto text-destructive hover:text-destructive', TOUCH)}
          disabled={remove.isPending || (stored === undefined && upsert.data === undefined)}
          onClick={(): void => {
            remove.mutate(module.id);
          }}
        >
          <Trash2 aria-hidden="true" />
          Remove
        </Button>
      </div>

      {upsert.isError ? <ErrorBanner error={upsert.error} /> : null}
      {remove.isError ? <ErrorBanner error={remove.error} /> : null}
      {check.isError ? <ErrorBanner error={check.error} /> : null}
      {check.isSuccess ? (
        <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
          OnLogin finished for <code className="font-mono">{module.name}</code>: status{' '}
          <code className="font-mono">{check.data.account.status}</code>.
        </p>
      ) : null}
    </form>
  );
}

/**
 * The accounts list: cards for every ENABLED AccountSupport module,
 * joined against GET /api/accounts for the stored username + login
 * status. FMD2 parity: exactly one account per site
 * (frmAccountManager). Owner directive: only ENABLED sites are listed
 * (disabled sites are off the manager until re-enabled).
 *
 * Render cap (ADAPT): sites WITH a stored account always render;
 * credential-less sites render the first UNSTORED_CAP with a "Show
 * all" expander — the production registry carries hundreds of
 * account-capable sites and the FMD2 grid never had to virtualize.
 */
export const UNSTORED_ACCOUNT_CAP = 24;

export function AccountsSection(props: {
  readonly modules: readonly ModuleSummaryT[];
  readonly onOpenCookies: (moduleId: string) => void;
}): ReactElement {
  const accounts = useAccounts();
  const [showAll, setShowAll] = useState(false);
  const isMobile = useMediaQuery(MOBILE_QUERY);
  const supported: readonly ModuleSummaryT[] = props.modules.filter(
    (m): boolean => m.accountSupport && m.enabled,
  );
  const byId: Map<string, { username: string; status: AccountStatusT }> = new Map(
    (accounts.data?.accounts ?? []).map((a): [string, { username: string; status: AccountStatusT }] => [
      a.moduleId,
      { username: a.username, status: a.status },
    ]),
  );
  const stored: readonly ModuleSummaryT[] = supported.filter((m): boolean => byId.has(m.id));
  // D-27 / L-09 (SFW first): adult sites after the rest (stable sort —
  // the registry order is kept within each group)
  const unstored: readonly ModuleSummaryT[] = supported
    .filter((m): boolean => !byId.has(m.id))
    .sort((a, b): number => adultLastRank(a.category) - adultLastRank(b.category));
  const visibleUnstored: readonly ModuleSummaryT[] =
    showAll || unstored.length <= UNSTORED_ACCOUNT_CAP ? unstored : unstored.slice(0, UNSTORED_ACCOUNT_CAP);
  const hidden: number = unstored.length - visibleUnstored.length;

  return (
    <section aria-label="Accounts" className="accounts-section" data-testid="accounts-section">
      <h2 className="mb-2 text-lg font-semibold">
        Accounts{' '}
        <span className="text-sm font-normal text-muted-foreground">
          ({supported.length} enabled site{supported.length === 1 ? '' : 's'} with account support)
        </span>
      </h2>
      {supported.length === 0 ? (
        <EmptyState title="No enabled account-supporting sites">
          <p>No enabled site declares AccountSupport; enable a site to manage its account here.</p>
        </EmptyState>
      ) : accounts.isError ? (
        <ErrorBanner error={accounts.error} />
      ) : (
        <>
          <div className="grid gap-3 lg:grid-cols-2">
            {stored.map((module): ReactElement => {
              const storedAccount = byId.get(module.id);
              return (
                <AccountCard
                  key={module.id}
                  module={module}
                  {...(storedAccount !== undefined ? { stored: storedAccount } : {})}
                  onOpenCookies={props.onOpenCookies}
                />
              );
            })}
            {visibleUnstored.map((module): ReactElement => (
              <AccountCard
                key={module.id}
                module={module}
                onOpenCookies={props.onOpenCookies}
                startCollapsed={isMobile}
              />
            ))}
          </div>
          {hidden > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={cn('mt-3', TOUCH)}
              onClick={(): void => {
                setShowAll(true);
              }}
            >
              Show all {String(unstored.length)} sites ({String(hidden)} more)
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
