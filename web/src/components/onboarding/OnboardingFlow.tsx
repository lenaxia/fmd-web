/**
 * OnboardingFlow ([salted-pintail-shines]; R6-aligned by
 * [tsk-obscure-drifter-orders]): the three-step welcome — ONE core
 * choice (which site catalogs to install) plus a files peek and an
 * optional webhook. Deliberately NOT a wizard framework: the steps are
 * URL truth (?welcome=1&step=sites|files|notify — shareable,
 * reloadable, back-navigable), every action reuses an EXISTING seam
 * (per-site catalog provision, preferred-sites allowlist, webhook
 * settings, the FMD2 import card, the Add-by-URL paste box), and the
 * only new state anywhere is the one-way completion flag.
 *
 * R6 alignment: the sites step is NOT a bespoke installer — it renders
 * the SHARED SiteRow (I3: the same identity block + chips — catalog
 * state, availability, capabilities — as every site list), carries the
 * row-level 'Install catalog' action wherever the catalog is missing
 * (R4), and the install runs through the ONE install progress
 * experience (install-progress.tsx — the same toast copy, WS phases
 * and terminal states as the Settings registry's row action and the
 * site-browse auto-provision). The preferred-sites star is the step's
 * allowlist seam (the picker's one-decision add posture).
 *
 * The API token and the check cadence are DELIBERATELY ABSENT (owner
 * design): the token is discoverable in Settings, cadence has sane
 * defaults — neither is a step.
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { Check, FolderTree, Loader2, Search, X } from 'lucide-react';
import { toast } from 'sonner';
import {
  useCompleteOnboarding,
  useModules,
  usePreferredSites,
  useSetPreferredSites,
  useSettings,
  type ModuleSummaryT,
} from '../../api/hooks';
import { SiteRow } from '../SiteRow';
import { dedupeModulesByName } from '../../state/site-management';
import { exampleChapterFileName, starterSetSites } from './example-filename';
import { STARTER_READINESS_LABEL, starterReadiness, useStarterCheck, type StarterReadiness } from './starter-check';
import { WebhookNotifyForm } from './WebhookNotifyForm';
import { requestPasteUrlFocus } from '../../state/paste-url-arm';
import { navigate, replaceRoute, routeToHash, type Route } from '../../router';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from 'cn';

export type OnboardingStep = 'sites' | 'files' | 'notify';
export const ONBOARDING_STEPS: readonly { readonly step: OnboardingStep; readonly label: string }[] = [
  { step: 'sites', label: 'Sites' },
  { step: 'files', label: 'Files' },
  { step: 'notify', label: 'Notify' },
];

/** The ?step= vocabulary — anything else falls back to 'sites'. */
export function parseOnboardingStep(raw: string | undefined): OnboardingStep {
  return raw === 'files' || raw === 'notify' ? raw : 'sites';
}

/** STEP 1 — Pick your sites: the curated starter set + a searchable
 * list over the live registry — every row the SHARED SiteRow (R3/I3:
 * same chips as the Settings registry and every picker), the row-level
 * 'Install catalog' action wherever the catalog is missing (R4) and
 * the preferred-sites star (the allowlist seam). Installing happens ON
 * THE ROW through the ONE install progress experience (R6) — the same
 * 'Installing the <site> site catalog…' toast, WS phase progress and
 * terminal states as everywhere else; the step never batches installs
 * behind its own UI. */
/** The starter row's state chip: real reachability in words. */
function StarterReadinessChip(props: { readonly readiness: StarterReadiness }): ReactElement {
  const failed = props.readiness === 'blocked' || props.readiness === 'unreachable';
  return (
    <Badge
      variant={failed ? 'destructive' : 'secondary'}
      className="starter-readiness"
      data-testid="starter-readiness"
    >
      {STARTER_READINESS_LABEL[props.readiness]}
    </Badge>
  );
}

function SitesStep(props: { readonly onDone: () => void }): ReactElement {
  const modules = useModules();
  const preferred = usePreferredSites();
  const setPreferred = useSetPreferredSites();

  const [needle, setNeedle] = useState('');

  const registry: readonly ModuleSummaryT[] = useMemo(
    (): readonly ModuleSummaryT[] => (modules.data?.modules ?? []).filter((module): boolean => module.enabled),
    [modules.data],
  );
  const starter = useMemo((): readonly ModuleSummaryT[] => starterSetSites(registry), [registry]);
  // The intro states what the rows below actually show (ux-desktop D-11).
  // Story 56: 'ready' is a SITE fact, not just a catalog one — each
  // never-checked starter is checked once (starter-check.ts), and a
  // starter reads 'ready' only when its catalog is installed AND it
  // answered; blocked / unreachable starters say so.
  const checking = useStarterCheck(starter);
  const readiness = new Map(
    starter.map((module): [string, StarterReadiness] => [module.id, starterReadiness(module, checking.has(module.id))]),
  );
  const readyCount: number = [...readiness.values()].filter((r): boolean => r === 'ready').length;
  const failedCount: number = [...readiness.values()].filter(
    (r): boolean => r === 'blocked' || r === 'unreachable',
  ).length;
  const startersReady: boolean = starter.length > 0 && readyCount === starter.length;

  const lowered = needle.trim().toLowerCase();
  const matches = useMemo(
    (): readonly ModuleSummaryT[] =>
      lowered === ''
        ? []
        : registry.filter((module): boolean => module.name.toLowerCase().includes(lowered)),
    [registry, lowered],
  );
  const SHOWN = 30;
  // Name-dedupe (R3, the picker posture): mirror ids sharing a name
  // collapse to one row (a preferred member wins the representative
  // slot) — searching a name with fifteen mirrors shows ONE row.
  const shownGroups = useMemo(
    (): readonly { readonly module: ModuleSummaryT; readonly count: number }[] =>
      dedupeModulesByName(matches.slice(0, SHOWN)).map((group) => ({
        module: group.module,
        count: group.count,
      })),
    [matches],
  );

  const preferredIds = useMemo((): ReadonlySet<string> => new Set(preferred.data?.sites ?? []), [preferred.data]);

  // The picker's one-decision add posture: the star appends at the END
  // of the canonical order (prunable later from Browse).
  const onTogglePreferred = (module: ModuleSummaryT): void => {
    const current = preferred.data?.sites ?? [];
    const next = preferredIds.has(module.id)
      ? current.filter((id): boolean => id !== module.id)
      : [...current, module.id];
    setPreferred.mutate(next);
  };

  return (
    <div data-testid="onboarding-step-sites">
      <h3 className="text-lg font-semibold">Pick your sites</h3>
      <p className="mt-1 text-sm text-muted-foreground" data-testid="onboarding-sites-intro">
        {startersReady
          ? 'The popular starters below were installed during first-run setup and answered a check, so they are ready to search. To add another site, search for it below and use its Install catalog button; searches cover the site as soon as its catalog lands.'
          : failedCount > 0
            ? `${readyCount === 0 ? `None of the ${String(starter.length)} starters` : `${String(readyCount)} of ${String(starter.length)} starters`} answered a check from this server; each row's label says why (a site blocked by an anti-bot challenge needs a bypass, an unreachable one may need a proxy — Settings → Proxy). Search for another site below and use its Install catalog button.`
            : starter.length > 0 && starter.every((module): boolean => module.catalogInstalled)
              ? 'The popular starters below were installed during first-run setup; the label next to a starter says whether that site answers from this server. To add another site, search for it below and use its Install catalog button.'
              : 'Sites without a catalog show an Install catalog button: it runs the same install you get everywhere else, and searches cover the site as soon as its catalog lands.'}{' '}
        Star the sites you follow most; those become your preferred sites (prune them any time from Browse).
      </p>

      {modules.isPending ? (
        <p role="status" className="mt-3 text-sm text-muted-foreground">
          Loading the site registry…
        </p>
      ) : modules.isError ? (
        <p role="alert" className="mt-3 text-sm text-destructive">
          The site registry could not be loaded ({modules.error.message}).
        </p>
      ) : (
        <>
          <h4 className="mb-2 mt-4 text-sm font-semibold">Popular starters</h4>
          <ul
            className="m-0 list-none rounded-lg border border-border bg-surface p-0"
            aria-label="Starter sites"
            data-testid="onboarding-starter-list"
          >
            {starter.length === 0 ? (
              <li className="px-3 py-3 text-sm text-muted-foreground">
                The starter set is not in this registry — search for your sites below instead.
              </li>
            ) : (
              starter.map((module): ReactElement => (
                <li
                  key={module.id}
                  data-testid={`onboarding-site-${module.id}`}
                  data-readiness={readiness.get(module.id)}
                >
                  <SiteRow
                    module={module}
                    isPreferred={preferredIds.has(module.id)}
                    {...(setPreferred.isPending ? {} : { onTogglePreferred })}
                    stateChip={<StarterReadinessChip readiness={readiness.get(module.id) ?? 'not-checked'} />}
                  />
                </li>
              ))
            )}
          </ul>

          <form
            className="mt-4 flex flex-wrap items-center gap-2"
            aria-label="Search all sites"
            onSubmit={(event): void => {
              event.preventDefault(); // live filtering
            }}
          >
            <label htmlFor="onboarding-site-search" className="flex items-center gap-2 text-sm font-medium">
              <Search aria-hidden="true" className="size-4" />
              <span className="max-md:sr-only">Search all sites</span>
              <span className="md:sr-only">Search</span>
            </label>
            <Input
              id="onboarding-site-search"
              name="q"
              type="search"
              className="min-w-0 flex-1 md:max-w-sm"
              placeholder="Name or category"
              data-testid="onboarding-site-search"
              value={needle}
              onChange={(event): void => {
                setNeedle(event.target.value);
              }}
            />
          </form>
          {lowered !== '' ? (
            matches.length === 0 ? (
              <p className="mt-2 text-sm text-muted-foreground" data-testid="onboarding-search-empty">
                No sites match “{needle.trim()}”.
              </p>
            ) : (
              <ul
                className="mt-2 list-none rounded-lg border border-border bg-surface p-0"
                aria-label="Search results"
                data-testid="onboarding-search-list"
              >
                {shownGroups.map(
                  (group): ReactElement => (
                    <li key={group.module.id} data-testid={`onboarding-site-${group.module.id}`}>
                      <SiteRow
                        module={group.module}
                        mirrors={group.count}
                        isPreferred={preferredIds.has(group.module.id)}
                        {...(setPreferred.isPending ? {} : { onTogglePreferred })}
                      />
                    </li>
                  ),
                )}
              </ul>
            )
          ) : null}
          {matches.length > SHOWN ? (
            <p className="mt-2 text-xs text-muted-foreground">
              Showing {String(SHOWN)} of {String(matches.length)} matches — keep typing to narrow.
            </p>
          ) : null}
        </>
      )}

      <div className="mt-5 flex flex-wrap items-center gap-2">
        {/* Installs happen ON THE ROW (the shared action + progress
         * toast); continuing never waits on them — a long install
         * settles in the background and the catalog is there when the
         * user searches. */}
        <Button
          type="button"
          size="sm"
          className="max-md:min-h-touch-target"
          data-testid="onboarding-install-continue"
          onClick={props.onDone}
        >
          <Check aria-hidden="true" />
          Continue
        </Button>
      </div>
      <p className="mt-3 text-sm">
        <a
          className="text-primary underline underline-offset-2"
          href={routeToHash('settings', { section: 'import' })}
          data-testid="onboarding-import-escape"
        >
          Migrating from desktop FMD2? Import instead
        </a>
      </p>
    </div>
  );
}

/** STEP 2 — Files peek: DISPLAY-ONLY, no fake runtime config. The
 * library root is deployment-level truth (FMD_WEB_DATA_DIR / the
 * volume), the output format default is the server's frozen default,
 * and the example filename renders the frozen convention so it is
 * visible BEFORE anything downloads. */
/** D-33: the real check cadence (Settings → Favorites), not "a sane default". */
export function checkCadenceText(favorites: { readonly intervalMinutes: number; readonly checkAtStartup: boolean } | undefined): string {
  if (favorites === undefined) {
    return 'New-chapter checks run on a schedule.';
  }
  const startup = favorites.checkAtStartup ? ' and at startup' : '';
  if (favorites.intervalMinutes === 0) {
    return favorites.checkAtStartup
      ? 'New-chapter checks run at startup only (the schedule is off).'
      : 'Scheduled new-chapter checks are off.';
  }
  const every =
    favorites.intervalMinutes % 60 === 0
      ? `${String(favorites.intervalMinutes / 60)} ${favorites.intervalMinutes === 60 ? 'hour' : 'hours'}`
      : `${String(favorites.intervalMinutes)} minutes`;
  return `New-chapter checks run every ${every}${startup}.`;
}

function FilesStep(props: { readonly onDone: () => void }): ReactElement {
  const settings = useSettings();
  const format: string = settings.data?.output?.format ?? 'cbz';
  const template: string = settings.data?.output?.chapterNameTemplate ?? '%NUMBERING% %CHAPTER%';
  const example = exampleChapterFileName(template, format);

  return (
    <div data-testid="onboarding-step-files">
      <h3 className="text-lg font-semibold">Where files land</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        A peek at the download conventions — nothing to configure here.
      </p>
      <dl className="mt-4 grid gap-3 rounded-lg border border-border bg-surface px-4 py-4 text-sm">
        <div className="grid gap-1">
          <dt className="font-medium">Library root</dt>
          <dd className="grid gap-1 text-muted-foreground">
            {/* D-33: the folder in words first, then where it is in the
             * docker image; the variable is the how-to, not the answer */}
            <span data-testid="onboarding-library-root">
              One folder per series in the <strong className="font-medium text-foreground">library</strong> folder of
              the app&apos;s data directory — <code className="rounded bg-surface-hover px-1.5 py-0.5 text-xs">/app/data/library/&lt;series&gt;/</code>{' '}
              in the docker image.
            </span>
            <span>
              The data directory is chosen at deployment (the docker volume, or the{' '}
              <code className="text-xs">FMD_WEB_DATA_DIR</code> environment variable); it is not
              configurable from this app.
            </span>
          </dd>
        </div>
        <div className="grid gap-1">
          <dt className="font-medium">Output format</dt>
          <dd className="text-muted-foreground" data-testid="onboarding-format-default">
            {format.toUpperCase()} (the default — change it in Settings → Output)
          </dd>
        </div>
        <div className="grid gap-1">
          <dt className="font-medium">Example filename</dt>
          <dd className="grid gap-1 text-muted-foreground">
            <span>
              Chapter 4 of a series names its file like this (the file name pattern is in Settings →
              Output):
            </span>
            <code className="w-fit rounded bg-surface-hover px-1.5 py-0.5 text-xs" data-testid="onboarding-example-filename">
              {example}
            </code>
          </dd>
        </div>
      </dl>
      <p className="mt-3 text-sm text-muted-foreground">
        <FolderTree aria-hidden="true" className="mr-1 inline size-4" />
        {checkCadenceText(settings.data?.favorites)} Change it in{' '}
        <a
          className="text-primary underline underline-offset-2"
          href={routeToHash('settings', { section: 'favorites' })}
          data-testid="onboarding-cadence-link"
        >
          Settings → Favorites
        </a>
        .
      </p>
      <div className="mt-5">
        <Button
          type="button"
          size="sm"
          className="max-md:min-h-touch-target"
          data-testid="onboarding-files-continue"
          onClick={props.onDone}
        >
          Continue
        </Button>
      </div>
    </div>
  );
}

/** STEP 3 — Notify (optional, skippable): the webhook settings surface
 * embedded (url + optional secret + test-send). Skip = finish. */
function NotifyStep(props: { readonly onFinish: () => void; readonly pending: boolean }): ReactElement {
  return (
    <div data-testid="onboarding-step-notify">
      <h3 className="text-lg font-semibold">Get notified (optional)</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        One webhook, your choice of receiver. This is entirely optional — the inbox is the source
        of truth with or without it.
      </p>
      <div className="mt-4">
        <WebhookNotifyForm />
      </div>
      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="max-md:min-h-touch-target"
          disabled={props.pending}
          data-testid="onboarding-finish"
          onClick={props.onFinish}
        >
          {props.pending ? <Loader2 aria-hidden="true" className="animate-spin" /> : <Check aria-hidden="true" />}
          {props.pending ? 'Finishing…' : 'Finish setup'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="max-md:min-h-touch-target"
          disabled={props.pending}
          data-testid="onboarding-skip-notify"
          onClick={props.onFinish}
        >
          Skip — finish without notifications
        </Button>
      </div>
    </div>
  );
}

/**
 * The flow shell: URL-as-truth steps (plain links — keyboard reachable,
 * shareable, back-navigable), a heading that takes focus on step
 * change (screen-reader step announcements), and the shared FINISH:
 * set the one-way flag, land on Browse with the Add-by-URL paste box
 * focused and follow-your-first-series guidance.
 */
export function OnboardingFlow(props: { readonly route: Route }): ReactElement {
  const step = parseOnboardingStep(props.route.query['step']);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const complete = useCompleteOnboarding();

  // Announce the step change to keyboard/screen-reader users: the
  // heading takes focus on every step transition (including the
  // initial mount of the flow).
  useEffect((): void => {
    headingRef.current?.focus();
  }, [step]);

  const goTo = (next: OnboardingStep): void => {
    navigate('inbox', { welcome: '1', step: next });
  };

  // FINISH (and step-3 Skip): set the one-way flag, land on Browse
  // with the Add-by-URL paste box FOCUSED, and say what to do next.
  const onFinish = (): void => {
    complete.mutate(undefined, {
      onSuccess: (): void => {
        navigate('browse', {});
        requestPasteUrlFocus();
        toast.success('Setup done — follow your first series by pasting any manga URL.');
      },
      onError: (): void => {
        toast.error('Finishing setup failed; try again in a moment.');
      },
    });
  };

  const index = ONBOARDING_STEPS.findIndex((entry): boolean => entry.step === step);

  return (
    <section
      aria-label="First-run setup"
      data-testid="onboarding-flow"
      className="rounded-lg border border-border bg-surface px-4 py-5"
    >
      <div className="flex items-start justify-between gap-3">
        <h2
          ref={headingRef}
          tabIndex={-1}
          className="text-lg font-semibold outline-none"
          data-testid="onboarding-flow-title"
        >
          Set up fmd-web
        </h2>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Close setup (it stays available under Settings)"
          data-testid="onboarding-flow-close"
          onClick={(): void => {
            // Close WITHOUT completing — the card stays available on
            // the empty inbox (a hint, never a gate).
            replaceRoute('inbox', {});
          }}
        >
          <X aria-hidden="true" />
        </Button>
      </div>

      <nav aria-label="Setup steps" className="mt-3">
        <ol className="m-0 flex list-none items-center gap-1 p-0">
          {ONBOARDING_STEPS.map((entry, entryIndex): ReactElement => {
            const active = entry.step === step;
            return (
              <li key={entry.step} className="flex items-center gap-1">
                <a
                  href={routeToHash('inbox', { welcome: '1', step: entry.step })}
                  data-testid={`onboarding-step-link-${entry.step}`}
                  aria-current={active ? 'step' : undefined}
                  className={cn(
                    'inline-flex min-h-touch-target items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors',
                    active
                      ? 'border-transparent bg-primary text-primary-foreground'
                      : 'border-border text-muted-foreground hover:bg-surface-hover hover:text-foreground',
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'inline-flex size-4 items-center justify-center rounded-full text-[10px] font-semibold',
                      active ? 'bg-primary-foreground/20' : 'bg-surface-hover',
                    )}
                  >
                    {entryIndex < index ? <Check className="size-3" /> : String(entryIndex + 1)}
                  </span>
                  {entry.label}
                </a>
                {entryIndex < ONBOARDING_STEPS.length - 1 ? (
                  <span aria-hidden="true" className="text-muted-foreground">
                    →
                  </span>
                ) : null}
              </li>
            );
          })}
        </ol>
      </nav>

      <div className="mt-4">
        {step === 'sites' ? <SitesStep onDone={(): void => goTo('files')} /> : null}
        {step === 'files' ? <FilesStep onDone={(): void => goTo('notify')} /> : null}
        {step === 'notify' ? <NotifyStep onFinish={onFinish} pending={complete.isPending} /> : null}
      </div>
    </section>
  );
}
