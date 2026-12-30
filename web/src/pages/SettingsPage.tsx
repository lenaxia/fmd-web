/**
 * Settings (§9/§10): module registry with capability + known-broken
 * badges (§5.10, D3), per-module options editor (combobox INDEX
 * semantics) + cookies editor, sync buttons (modules / all catalogs),
 * and the D20 first-run bootstrap empty state with surfaced progress.
 *
 * v0.3.1 Websites rebuild (tsk-skilled-tabby-blooms): the module list
 * is a FACETED registry view — LANGUAGE (FMD2 categories with the
 * -Scanlation suffix collapsed), H-STATUS and NEEDS SETUP chips with
 * live counts + text search, all URL-synced (?q=&lang=&h=&setup=,
 * chips push / typing replaces — back-navigation restores the
 * selection). The registry is sorted by (category, name) client-side
 * so each category renders ONE header with its true count (the
 * v0.3.0 adjacent-equals grouping over registration-ordered rows
 * split languages into "English (1)" shards — the "only 1 english
 * site" misread). Global Enable/Disable-all bulk controls scope to
 * the CURRENT filtered selection (ids[] write) with a confirm on the
 * destructive direction; the global proxy editor lives in an
 * inline-expandable box (ProxySettings).
 *
 * Design-system retrofit: PageHeader + toolbar Buttons (with sonner
 * progress toasts — additive, distinct from the pinned inline status
 * texts) + the virtualized module list. The registry is 454 sites in
 * production — ListPanel virtualizes it above the threshold while
 * fixture-sized lists stay plain DOM.
 *
 * [tsk-verdant-henna-pearls] R3 mirror-group signal (the UX-WORKFLOWS
 * I3 residual): the registry keeps one row PER MODULE id (enable/
 * configure/resync are per-mirror actions and stay per-row) but each
 * same-name row now carries the pickers' ×N annotation (registry-WIDE
 * name count, `mirrorCountsByName`), so catalog-less mirror modules
 * read as one site's mirrors — presentational only, no row dropped,
 * no URL vocabulary touched.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { ArrowLeft, RadioTower, RefreshCw, RotateCw, Sparkles, X } from 'lucide-react';
import {
  useCheckModule,
  useModules,
  useProvisionCatalog,
  syncAllFailureSummary,
  useSyncAllCatalogs,
  useSyncModules,
  useUpdateModule,
  type ModuleSummaryT,
  proxyUpdateFromView,
  type ProxySettingsUpdateT,
} from '../api/hooks';
import { AccountsSection } from '../components/AccountsSection';
import { ApiTokenSection } from '../components/ApiTokenSection';
import { SiteRow } from '../components/SiteRow';
import { GlobalBulkControls, CategoryBulkControls } from '../components/ModuleListControls';
import { ModuleFacets } from '../components/settings/ModuleFacets';
import { OutputDefaultsForm } from '../components/OutputDefaultsForm';
import { FavoritesSettingsForm } from '../components/FavoritesSettingsForm';
import { ImportFromFmd2Card } from '../components/settings/ImportFromFmd2Card';
import { WebhookNotifyForm } from '../components/onboarding/WebhookNotifyForm';
import { ProxySettingsSection } from '../components/ProxySettings';
import {
  AboutSection,
  DiagnosticsSection,
  FilenamePolicySection,
  PerformanceSection,
  RetentionSection,
} from '../components/settings/ParitySweepSections';
import { EmptyState } from '@/components/patterns/EmptyState';
import { ErrorBanner } from '@/components/patterns/ErrorBanner';
import { ListPanel } from '@/components/patterns/ListPanel';
import { PageHeader } from '@/components/patterns/PageHeader';
import { progressToast, type ProgressToastHandle } from '@/components/patterns/ProgressToast';
import {
  failInstallToast,
  InstallProgressWatch,
  settleInstallToast,
  startInstallToast,
} from '../components/catalog/install-progress';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/patterns/NativeSelect';
import { OptionsEditor } from '../components/OptionsEditor';
import { navigate, replaceRoute } from '../router';
import { useRoute } from '../state/use-route';
import { motionSafeScrollBehavior, useMediaQuery } from '../state/use-media-query';
import { MOBILE_QUERY } from '@/components/patterns/MobileDisclosure';
import { mirrorCountsByName, originLabel } from '../state/site-management';
import {
  facetCounts,
  filterModules,
  adultLastRank,
  categoryLabel,
  languageOf,
  parseModuleFilter,
  serializeModuleFilter,
  type ModuleFilterState,
} from '../state/module-facets';

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i): boolean => v === b[i]);
}

/**
 * Section wayfinding (UX audit T-1/T-2): the page is one long scroll
 * by design (every section stays in flow — printable, findable,
 * screen-reader heading-jump friendly); this registry drives the
 * STICKY section nav that makes each section one click away from
 * anywhere. The Websites registry is FIRST (T-2): it is the page's
 * main job — 454 sites — while the rarely-touched global forms follow.
 * `?section=` is the URL-as-truth anchor (deep-linkable, back/forward
 * restores the jump); section ids are stable API for e2e/docs.
 */
const SETTINGS_SECTIONS: readonly { readonly id: string; readonly label: string }[] = [
  { id: 'websites', label: 'Sites' },
  { id: 'proxy', label: 'Proxy' },
  { id: 'api-token', label: 'API token' },
  { id: 'performance', label: 'Performance' },
  { id: 'retention', label: 'Retention' },
  { id: 'filename-policy', label: 'Filename policy' },
  { id: 'output', label: 'Output' },
  { id: 'favorites', label: 'Favorites' },
  { id: 'webhook', label: 'Webhook' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'diagnostics', label: 'Diagnostics' },
  { id: 'about', label: 'About' },
];

/**
 * Deep-linkable section anchors WITHOUT a nav chip
 * ([salted-pintail-shines]): the import card's escape-hatch link from
 * the onboarding flow targets `?section=import`; adding a visible chip
 * would change the settings nav (and its committed visual baselines)
 * for an affordance the section list never owed. The scroll effect
 * validates against ids + these extras, so the deep link works.
 */
const HIDDEN_SECTION_IDS: readonly string[] = ['import'];

const SETTINGS_SECTION_IDS: readonly string[] = [
  ...SETTINGS_SECTIONS.map((s): string => s.id),
  ...HIDDEN_SECTION_IDS,
];

/** Anchor wrapper id for a section (`settings-section-<id>`). */
export function settingsSectionAnchor(id: string): string {
  return `settings-section-${id}`;
}

const EMPTY_PROXY: ProxySettingsUpdateT = { type: '', host: '', port: '', user: '' };

function ModuleProxyEditor(props: { module: ModuleSummaryT }): ReactElement {
  const update = useUpdateModule();
  const [override, setOverride] = useState(props.module.proxy !== null);
  // The override's password is write-only (`passSet`); this editor has
  // no password field, so the update omits `pass` and the server keeps
  // the stored one while host + user are unchanged.
  const [draft, setDraft] = useState<ProxySettingsUpdateT>(
    props.module.proxy !== null ? proxyUpdateFromView(props.module.proxy) : EMPTY_PROXY,
  );

  const save = (): void => {
    // unchecked = inherit the global config (explicit null clears the override)
    update.mutate({ id: props.module.id, proxy: override ? draft : null });
  };

  return (
    <form
      className="proxy-override-form mt-3 grid max-w-md grid-cols-[max-content_1fr] content-center gap-x-4 gap-y-2"
      aria-label={`Proxy override for ${props.module.name}`}
      onSubmit={(event: FormEvent<HTMLFormElement>): void => {
        event.preventDefault();
        save();
      }}
    >
      <label
        htmlFor={`proxy-override-${props.module.id}`}
        className="col-span-2 flex items-center gap-2 text-sm font-medium max-md:min-h-touch-target"
      >
        <input
          id={`proxy-override-${props.module.id}`}
          type="checkbox"
          className="size-4 shrink-0 accent-(--primary)"
          checked={override}
          onChange={(e): void => {
            setOverride(e.target.checked);
          }}
        />{' '}
        Site proxy override {override ? '' : '(inherits the global proxy)'}
      </label>
      {override && props.module.proxy?.passState === 'sealed-unreadable' ? (
        <p className="col-span-2 text-xs text-destructive" data-testid={`proxy-override-pass-unreadable-${props.module.id}`}>
          The stored password can&apos;t be read (its key is missing); saving keeps it while the host and user stay
          the same. Restore the key to bring it back.
        </p>
      ) : null}
      {override ? (
        <>
          <label htmlFor={`proxy-type-${props.module.id}`} className="text-sm font-medium leading-9">Type</label>
          <NativeSelect
            id={`proxy-type-${props.module.id}`}
            value={draft.type}
            onChange={(e): void => {
              const type = e.target.value as ProxySettingsUpdateT['type'];
              setDraft(type === '' ? EMPTY_PROXY : { ...draft, type });
            }}
          >
            <option value="">none</option>
            <option value="HTTP">HTTP</option>
            <option value="SOCKS4">SOCKS4</option>
            <option value="SOCKS5">SOCKS5</option>
          </NativeSelect>
          <label htmlFor={`proxy-host-${props.module.id}`} className="text-sm font-medium leading-9">Host</label>
          <Input
            id={`proxy-host-${props.module.id}`}
            value={draft.host}
            onChange={(e): void => {
              setDraft({ ...draft, host: e.target.value });
            }}
          />
          <label htmlFor={`proxy-port-${props.module.id}`} className="text-sm font-medium leading-9">Port</label>
          <Input
            id={`proxy-port-${props.module.id}`}
            value={draft.port}
            onChange={(e): void => {
              setDraft({ ...draft, port: e.target.value });
            }}
          />
        </>
      ) : null}
      <div className="col-start-2 mt-2">
        <Button type="submit" size="sm" disabled={update.isPending}>
          Save site proxy
        </Button>
      </div>
    </form>
  );
}

function ModuleEditor(props: { module: ModuleSummaryT; onDone: () => void }): ReactElement {
  const update = useUpdateModule();
  const [cookies, setCookies] = useState('');
  return (
    <div className="module-editor mt-3 rounded-lg border bg-surface/40 p-4" aria-label={`Editor for ${props.module.name}`}>
      <OptionsEditor
        module={props.module}
        {...(props.module.optionValues !== undefined ? { stored: props.module.optionValues } : {})}
        saving={update.isPending}
        onSave={(values): void => {
          update.mutate({ id: props.module.id, options: values });
        }}
      />
      <form
        className="cookies-form mt-3 flex flex-col items-start gap-2"
        aria-label={`Cookies for ${props.module.name}`}
        onSubmit={(event: FormEvent<HTMLFormElement>): void => {
          event.preventDefault();
          update.mutate({ id: props.module.id, cookies });
        }}
      >
        <label htmlFor={`cookies-${props.module.id}`} className="text-sm font-medium">
          Cookies <span className="option-hint text-xs font-normal text-muted-foreground">(Cookie header string; User-Agent options live above)</span>
        </label>
        <textarea
          id={`cookies-${props.module.id}`}
          rows={2}
          className="w-full max-w-md rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs max-md:text-base shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/40"
          value={cookies}
          onChange={(e): void => {
            setCookies(e.target.value);
          }}
        />
        <Button type="submit" size="sm" variant="secondary" disabled={update.isPending || cookies === ''}>
          Save cookies
        </Button>
      </form>
      <ModuleProxyEditor module={props.module} />
      {update.isError ? <ErrorBanner error={update.error} /> : null}
      {update.isSuccess ? (
        <p role="status" aria-live="polite" className="mt-3 text-sm text-muted-foreground">
          {/* [UX-AUDIT T-5] the site NAME, never the raw hex id. */}
          Saved. Site <span className="font-medium">{props.module.name}</span> updated
          {update.data.enabled ? '' : ' (disabled)'}.
        </p>
      ) : null}
      <Button type="button" variant="outline" size="sm" className="mt-3" onClick={(): void => { props.onDone(); }}>
        <X aria-hidden="true" />
        Close
      </Button>
    </div>
  );
}

/**
 * Per-site 'Re-sync catalog' (FMD2 update-list parity): the existing
 * POST /api/sync/catalog/:id behind the R6 ONE install progress
 * experience (install-progress.tsx — the SAME toast copy, WS phase
 * progress, and terminal states as the row-level install action; the
 * two are siblings on one row and read as one action family);
 * only offered for sites with an INSTALLED catalog (installing a
 * missing one is the shared row action's job).
 */
function ResyncCatalogButton(props: { module: ModuleSummaryT }): ReactElement | null {
  const provision = useProvisionCatalog();
  const toast = useRef<ProgressToastHandle | null>(null);
  // The WS-phase watcher mounts only while THIS row's resync is in
  // flight (R6: the resync is an install — long, WS-progressed).
  const [watching, setWatching] = useState<ProgressToastHandle | null>(null);
  if (!props.module.catalogInstalled) {
    return null;
  }
  const pending: boolean =
    provision.isPending && provision.variables?.moduleId === props.module.id;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7"
        disabled={pending}
        aria-label={`Re-sync catalog for ${props.module.name}`}
        data-testid={`resync-catalog-${props.module.id}`}
        onClick={(): void => {
          toast.current = startInstallToast(props.module.name);
          setWatching(toast.current);
          provision.mutate(
            { moduleId: props.module.id },
            {
              onSuccess: (data): void => {
                settleInstallToast(toast.current, props.module.name, data.result);
                toast.current = null;
                setWatching(null);
              },
              onError: (): void => {
                failInstallToast(toast.current, props.module.name);
                toast.current = null;
                setWatching(null);
              },
            },
          );
        }}
      >
        <RotateCw aria-hidden="true" />
        {pending ? 'Syncing…' : 'Re-sync catalog'}
      </Button>
      {watching !== null ? (
        <InstallProgressWatch
          moduleId={props.module.id}
          siteName={props.module.name}
          toast={watching}
          active
        />
      ) : null}
    </>
  );
}

/**
 * Per-row 'Check' (dead-site discovery): ONE probe of the site's
 * RootURL through the module's own engine HTTP path. Pending state on
 * the button; the verdict lands as a toast (a 4xx answer is verdict
 * 'none' — the record intentionally unchanged, surfaced as such).
 * Deliberately SINGLE-site — no batch check-all (documented deferral).
 */
function CheckSiteButton(props: {
  module: ModuleSummaryT;
  /** ONE page-level mutation (perf: a per-row useMutation meant 1000
   * QueryClient observers churning on virtualized mount/unmount — the
   * Settings scroll budget regressed; the single mutation is keyed by
   * its `variables` (the module id) for per-row pending state). */
  check: ReturnType<typeof useCheckModule>;
}): ReactElement {
  const { module } = props;
  const check = props.check;
  const pending: boolean = check.isPending && check.variables === module.id;
  const toast = useRef<ProgressToastHandle | null>(null);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7"
        disabled={pending}
        aria-label={`Check whether ${props.module.name} is reachable`}
        data-testid={`check-site-${props.module.id}`}
        onClick={(): void => {
          toast.current = progressToast.start(`Checking ${module.name}…`);
          check.mutate(module.id, {
            onSuccess: (data): void => {
              if (toast.current !== null) {
                progressToast.done(toast.current, data.detail);
              }
            },
            onError: (): void => {
              if (toast.current !== null) {
                progressToast.fail(toast.current, `${module.name} check failed`);
              }
            },
          });
        }}
      >
        <RadioTower aria-hidden="true" />
        {pending ? 'Checking…' : 'Check'}
      </Button>
      {check.isError && check.variables === module.id ? <ErrorBanner error={check.error} /> : null}
    </>
  );
}

function ModuleRow(props: {
  readonly module: ModuleSummaryT;
  /** The page-level Check mutation (see CheckSiteButton — perf). */
  readonly siteCheck: ReturnType<typeof useCheckModule>;
  /**
   * The page-level install mutation + the R5 coordinator report: the
   * row-level 'Install catalog' action (R4) settles through here so a
   * hand-off visit (`from`) can return the user to their origin once
   * every install settles (R5).
   */
  readonly installProvision: ReturnType<typeof useProvisionCatalog>;
  readonly onInstallStart: (moduleId: string) => void;
  readonly onInstallSettled: (moduleId: string, outcome: 'ok' | 'failed') => void;
  /** Accounts-section cookies link-out: open + scroll to the editor. */
  readonly forceOpen: boolean;
  readonly onForceOpenHandled: () => void;
  /**
   * [tsk-verdant-henna-pearls] The registry's mirror-group signal:
   * how many modules in the WHOLE registry share this row's name (1 =
   * unique). Passed to SiteRow's `mirrors` — the pickers' ×N
   * annotation — so same-name mirror rows read as one site's mirrors
   * while every per-module row and control stays per-row.
   */
  readonly mirrorCount: number;
}): ReactElement {
  const update = useUpdateModule();
  const [open, setOpen] = useState(false);

  // The accounts card's "Cookies…" link-out opens the editor and
  // scrolls the row into view (the editor keeps its own state).
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect((): void => {
    if (props.forceOpen) {
      setOpen(true);
      rowRef.current?.scrollIntoView({ behavior: motionSafeScrollBehavior(), block: 'start' });
      props.onForceOpenHandled();
    }
  }, [props]);
  const editorOpen: boolean = open || props.forceOpen;

  return (
    <div className="module-row w-full" id={`module-row-${props.module.id}`} ref={rowRef}>
      {/* [cozy-piano-verifies] R3: the registry row IS the shared
       * SiteRow (same chips as every picker — catalog state +
       * availability + capabilities) composed with the registry-only
       * controls: the enable checkbox (leading), resync/check/
       * configure (trailing). R4: the row carries 'Install catalog'
       * wherever the catalog is missing — the remedy on the row that
       * reports the state. [tsk-verdant-henna-pearls] The row also
       * carries the mirror-group ×N (registry-WIDE name count —
       * SiteRow's `mirrors` annotation, the pickers' vocabulary):
       * per-mirror rows that read as one site's mirrors. */}
      <SiteRow
        module={props.module}
        mirrors={props.mirrorCount}
        installProvision={props.installProvision}
        onInstallStart={(): void => {
          props.onInstallStart(props.module.id);
        }}
        onInstallSettled={(outcome): void => {
          props.onInstallSettled(props.module.id, outcome);
        }}
        leading={
          <label
            htmlFor={`enabled-${props.module.id}`}
            className="flex items-center gap-2 max-md:min-h-touch-target max-md:min-w-touch-target max-md:justify-center"
          >
            <input
              id={`enabled-${props.module.id}`}
              type="checkbox"
              className="size-4 accent-(--primary)"
              checked={props.module.enabled}
              onChange={(e): void => {
                update.mutate({ id: props.module.id, enabled: e.target.checked });
              }}
            />
            <span className="sr-only">{`${props.module.name}: enable this site`}</span>
          </label>
        }
        trailing={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5 pr-3">
            <ResyncCatalogButton module={props.module} />
            <CheckSiteButton module={props.module} check={props.siteCheck} />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="ml-auto h-7"
              aria-expanded={editorOpen}
              onClick={(): void => {
                setOpen((prev) => !prev);
              }}
            >
              {editorOpen ? 'Hide options' : 'Configure'}
            </Button>
          </span>
        }
      />
      {update.isError ? <ErrorBanner error={update.error} /> : null}
      {editorOpen ? <ModuleEditor module={props.module} onDone={(): void => setOpen(false)} /> : null}
    </div>
  );
}

export function SettingsPage(): ReactElement {
  const modules = useModules();
  const siteCheck = useCheckModule();
  const syncModules = useSyncModules();
  const syncCatalogs = useSyncAllCatalogs();

  const moduleToast = useRef<ProgressToastHandle | null>(null);
  const catalogToast = useRef<ProgressToastHandle | null>(null);

  const [openEditorFor, setOpenEditorFor] = useState<string | null>(null);

  // The live hash is the facet/filter truth (App owns routing; this
  // subscription keeps ?q/?lang/?h/?setup/?catalog pure under typing +
  // back/forward — the same URL-sync channel the site picker uses).
  const route = useRoute({ name: 'settings', query: {} });

  // ── [cozy-piano-verifies] R5: return-to-origin (the install
  // hand-off) ──────────────────────────────────────────────────────
  // `from` carries the full origin hash (the search URL the excluded
  // chips / 'manage sites' hand-off came from). The page tracks every
  // install STARTED during the visit; once they have ALL settled —
  // and none failed — the user is returned to their origin with the
  // site's catalog now installed (and therefore searchable). A failed
  // install STAYS on the surface (the toast surfaced the failure; the
  // manual Return link is the exit).
  const installProvision = useProvisionCatalog();
  const routeFrom: string | undefined =
    route.query['from'] !== undefined && route.query['from'] !== ''
      ? route.query['from']
      : undefined;
  const [installs, setInstalls] = useState<Map<string, 'pending' | 'ok' | 'failed'>>(new Map());
  const onInstallStart = (moduleId: string): void => {
    setInstalls((prev): Map<string, 'pending' | 'ok' | 'failed'> => {
      const next = new Map(prev);
      next.set(moduleId, 'pending');
      return next;
    });
  };
  const onInstallSettle = (moduleId: string, outcome: 'ok' | 'failed'): void => {
    setInstalls((prev): Map<string, 'pending' | 'ok' | 'failed'> => {
      const next = new Map(prev);
      next.set(moduleId, outcome);
      return next;
    });
  };
  const returnToOrigin = (): void => {
    if (routeFrom !== undefined) {
      globalThis.location.hash = routeFrom;
    }
  };
  const firstAutoReturn = useRef(true);
  useEffect((): void => {
    if (!firstAutoReturn.current) {
      // one auto-return per visit: after returning, the effect's
      // guards (routeFrom gone) make this moot anyway; the flag keeps
      // StrictMode's double-invoke from double-navigating.
      return;
    }
    if (routeFrom === undefined || installs.size === 0) {
      return;
    }
    const outcomes: readonly ('pending' | 'ok' | 'failed')[] = [...installs.values()];
    if (outcomes.includes('pending')) {
      return;
    }
    if (outcomes.every((outcome): boolean => outcome === 'ok')) {
      firstAutoReturn.current = false;
      returnToOrigin();
    }
  }, [routeFrom, installs]);

  // ── section wayfinding (T-1): ?section= is the anchor truth ──────
  // A nav chip click PUSHES the section into the URL (back/forward
  // restore the jump) and scrolls; the effect covers the OTHER
  // hashchange sources (deep links, back/forward into a sectioned
  // URL). Manual scrolling never rewrites the URL — wayfinding is
  // click-driven only, no history noise.
  const activeSection: string = SETTINGS_SECTION_IDS.includes(route.query.section ?? '')
    ? (route.query.section ?? '')
    : '';
  // M-P1-1: a hand-off visit (`from`) lands on its banner, not on the
  // section below it — scrolling the section to the top put the banner
  // (which sits above the section nav) off-screen on phones. The banner
  // is scrolled to and focused once per visit, so its "install, then
  // return" job is the first thing seen and announced.
  const handoffBannerRef = useRef<HTMLDivElement>(null);
  const handoffFocused = useRef<string | undefined>(undefined);
  // Story 56 (progressive disclosure): on a phone the page shows ONE
  // section at a time — the chip nav switches it, Sites is the
  // default — instead of a 12,000 px scroll through every form. Desktop
  // keeps the single printable, find-in-page scroll. The other sections
  // stay mounted (hidden), so a draft survives a section switch.
  const isMobile = useMediaQuery(MOBILE_QUERY);
  const shownSection: string = activeSection === '' ? 'websites' : activeSection;
  const sectionHidden = (id: string): boolean => isMobile && id !== shownSection;
  const currentChip: string = isMobile ? shownSection : activeSection;
  useEffect((): void => {
    if (routeFrom !== undefined) {
      const banner = handoffBannerRef.current;
      banner?.scrollIntoView?.({ behavior: motionSafeScrollBehavior(), block: 'start' });
      if (banner !== null && handoffFocused.current !== routeFrom) {
        handoffFocused.current = routeFrom;
        banner.focus({ preventScroll: true });
      }
      return;
    }
    if (activeSection === '') {
      return;
    }
    document
      .getElementById(settingsSectionAnchor(activeSection))
      ?.scrollIntoView?.({ behavior: motionSafeScrollBehavior(), block: 'start' });
    // `modules.isPending` is a REQUIRED dep: on a cold deep link the
    // first run lands while the module-list loading stub is mounted
    // (the section anchors do not exist yet — the scroll no-ops), and
    // re-firing on the pending→ready flip is what performs the scroll
    // once the real sections render. Without it the deep link lands
    // at scroll-0 (review-blocker reproduction).
  }, [activeSection, modules.isPending, routeFrom]);

  const list = modules.data?.modules ?? [];
  const bootstrapRunning = syncModules.isPending || syncCatalogs.isPending;

  const runSyncModules = (): void => {
    moduleToast.current = progressToast.start('Site sync running…');
    syncModules.mutate(undefined, {
      onSuccess: (data): void => {
        if (moduleToast.current !== null) {
          progressToast.done(moduleToast.current, `Site sync complete: ${data.summary.totalModules} sites`);
        }
      },
      onError: (): void => {
        if (moduleToast.current !== null) {
          progressToast.fail(moduleToast.current, 'Site sync failed');
        }
      },
    });
  };

  const runSyncCatalogs = (): void => {
    catalogToast.current = progressToast.start('Catalog sync running…');
    syncCatalogs.mutate(undefined, {
      onSuccess: (data): void => {
        if (catalogToast.current !== null) {
          progressToast.done(catalogToast.current, `Catalog sync complete: ${data.results.length} catalog(s)`);
        }
      },
      onError: (error): void => {
        if (catalogToast.current !== null) {
          progressToast.fail(catalogToast.current, syncAllFailureSummary(error));
        }
      },
    });
  };

  if (modules.isPending) {
    return (
      <section aria-label="Settings">
        <PageHeader title="Settings" description="Site registry, accounts, output defaults and sync." />
        <p role="status" className="text-sm text-muted-foreground">Loading sites…</p>
      </section>
    );
  }
  if (modules.isError) {
    return (
      <section aria-label="Settings">
        <PageHeader title="Settings" description="Site registry, accounts, output defaults and sync." />
        <ErrorBanner error={modules.error} />
      </section>
    );
  }

  if (list.length === 0) {
    return (
      <section aria-label="Settings">
        <PageHeader title="Settings" description="Site registry, accounts, output defaults and sync." />
        <EmptyState
          title="No sites registered yet"
          action={
            <Button
              type="button"
              onClick={(): void => {
                runSyncModules();
              }}
              disabled={syncModules.isPending}
            >
              <RefreshCw aria-hidden="true" />
              {syncModules.isPending ? 'Syncing sites…' : 'Run site sync now'}
            </Button>
          }
        >
          <p>
            First-run bootstrap: with an empty data dir the server auto-triggers site and
            catalog sync, and progress shows here. If the registry is still empty, trigger it
            manually:
          </p>
          {syncModules.isPending ? <p role="status">Site sync running…</p> : null}
          {syncModules.isSuccess ? (
            <>
              <p role="status" aria-live="polite">
                Site sync finished: {syncModules.data.summary.registeredFiles}/
                {syncModules.data.summary.totalFiles} files registered,{' '}
                {syncModules.data.summary.totalModules} sites.
              </p>
              {syncModules.data.summary.failures.length > 0 ? (
                <p role="status">
                  {String(syncModules.data.summary.failures.length)} upstream-broken file(s) tolerated;
                  see the full list under Settings after the registry loads.
                </p>
              ) : null}
            </>
          ) : null}
        </EmptyState>
      </section>
    );
  }

  // ── faceted module list (Settings→Websites rebuild) ────────────────
  // Facet state lives in the URL (?q=&lang=&h=&setup=): chip clicks
  // PUSH (back/forward restore the selection), typing REPLACES (no
  // history spam) — the site picker's ?cats= channel, one facet
  // language app-wide. Unknown lang values drop against the registry
  // (a shared URL never filters to a mismatched registry).
  const validLangs: readonly string[] = [
    ...new Set(list.map((m): string => m.category.trim()).map(languageOf)),
  ];
  const filter = parseModuleFilter(route.query, validLangs);
  // The R5 origin and the active section ride EVERY settings URL
  // write (filter edits, wayfinding hops) so a hand-off visit never
  // strands its return context on the first facet click.
  const queryWith = (query: Record<string, string>): Record<string, string> => ({
    ...query,
    ...(activeSection !== '' ? { section: activeSection } : {}),
    ...(routeFrom !== undefined ? { from: routeFrom } : {}),
  });
  const writeFilter = (next: ModuleFilterState, mode: 'push' | 'replace' = 'push'): void => {
    const query = queryWith(serializeModuleFilter(next));
    if (mode === 'push') {
      navigate('settings', query);
    } else {
      replaceRoute('settings', query);
    }
  };
  const onFacetsChange = (next: ModuleFilterState): void => {
    // Typing carries q only → REPLACE (shareable URL, no history
    // spam); chip toggles are discrete facet changes → PUSH
    // (back/forward restore the selection).
    if (
      next.q !== filter.q &&
      arraysEqual(next.lang, filter.lang) &&
      arraysEqual(next.h, filter.h) &&
      arraysEqual(next.setup, filter.setup) &&
      next.avail === filter.avail
    ) {
      writeFilter(next, 'replace');
      return;
    }
    writeFilter(next, 'push');
  };

  const counts = facetCounts(list, filter);
  const filtered = filterModules(list, filter);
  const filterActive: boolean =
    filter.q !== '' || filter.lang.length > 0 || filter.h.length > 0 || filter.setup.length > 0 || filter.avail !== 'all';

  // ONE ListPanel stays virtualized for production-sized registries
  // (perf contract: 1000 modules); the category headers ride along as
  // interleaved list rows carrying the bulk controls (FMD2 tree
  // nodes). GROUPING FIX: the registry arrives in REGISTRATION order
  // (directory walk — categories interleave), so the list is sorted
  // by (category, name) client-side FIRST: one header per category
  // with its TRUE count (the v0.3.0 adjacent-equals bug split e.g.
  // English into dozens of "English (1)" headers — the "only 1
  // english site" misread). Raw registry rows with an EMPTY category
  // group as 'Unknown' (27 production sites ship categoryless).
  //
  // [tsk-verdant-henna-pearls] MIRROR-GROUP SIGNAL: counts are over
  // the FULL registry (never the filtered view) so every same-name
  // row carries the site's TRUE mirror count (×N) under any facet —
  // registry truth, not view truth; unique names carry no signal.
  const mirrorCounts = mirrorCountsByName(list);
  // L-09 (SFW first): the Adult group sorts after every other category.
  const sorted = [...filtered].sort((a, b): number => {
    const byAdult: number = adultLastRank(a.category) - adultLastRank(b.category);
    if (byAdult !== 0) return byAdult;
    const byCategory: number = categoryLabel(a.category).localeCompare(categoryLabel(b.category));
    return byCategory !== 0 ? byCategory : a.name.localeCompare(b.name);
  });
  type ModuleListRow =
    | { readonly kind: 'header'; readonly categories: string[]; readonly label: string; count: number }
    | { readonly kind: 'module'; readonly module: ModuleSummaryT; readonly mirrorCount: number };
  const rows: ModuleListRow[] = [];
  let currentHeader:
    | { readonly kind: 'header'; readonly categories: string[]; readonly label: string; count: number }
    | undefined;
  for (const module of sorted) {
    const label = categoryLabel(module.category);
    if (currentHeader === undefined || currentHeader.label !== label) {
      currentHeader = { kind: 'header', categories: [], label, count: 0 };
      rows.push(currentHeader);
    }
    // one header per DISPLAY label: FMD2's two adult ids ('H-Sites',
    // 'Adult') are one 'Adult' group whose bulk toggle covers both
    if (!currentHeader.categories.includes(module.category)) {
      currentHeader.categories.push(module.category);
    }
    currentHeader.count += 1;
    rows.push({ kind: 'module', module, mirrorCount: mirrorCounts.get(module.name) ?? 1 });
  }

  return (
    <section aria-label="Settings">
      <PageHeader
        title="Settings"
        description="Site registry, accounts, output defaults and sync."
        actions={
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={(): void => {
                runSyncModules();
              }}
              disabled={bootstrapRunning}
            >
              <RefreshCw aria-hidden="true" />
              {syncModules.isPending ? 'Syncing sites…' : 'Sync sites'}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={(): void => {
                runSyncCatalogs();
              }}
              disabled={bootstrapRunning}
            >
              <RefreshCw aria-hidden="true" />
              {syncCatalogs.isPending ? 'Syncing catalogs…' : 'Sync all catalogs'}
            </Button>
            {/* Onboarding re-entry ([salted-pintail-shines]): the
             * welcome flow lives on the inbox's first-run card, and
             * this is its always-available door back (the completion
             * flag only retires the card — never this). */}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={(): void => {
                navigate('inbox', { welcome: '1', step: 'sites' });
              }}
              data-testid="settings-run-setup"
            >
              <Sparkles aria-hidden="true" />
              Run setup
            </Button>
          </>
        }
      />

      {/* [cozy-piano-verifies] I6/R5: the hand-off visit states its job
       * in the first viewport — install (or manage) site catalogs,
       * then RETURN to the origin that sent you here. The manual
       * Return link is always present (the exit never depends on an
       * install succeeding); the auto-return effect above fires only
       * when every started install settled ok. */}
      {routeFrom !== undefined ? (
        <div
          ref={handoffBannerRef}
          data-testid="install-handoff-banner"
          role="note"
          tabIndex={-1}
          aria-label={`${(route.query['catalog'] ?? '').includes('missing') ? 'Install site catalogs' : 'Manage sites'}, then return to ${originLabel(routeFrom)}`}
          className="mb-3 scroll-mt-28 outline-none focus-visible:ring-2 focus-visible:ring-ring flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-md border bg-surface px-3 py-2 text-sm"
        >
          <span className="min-w-0 flex-1">
            <span className="font-medium">
              {(route.query['catalog'] ?? '').includes('missing') ? 'Install site catalogs' : 'Manage sites'}
            </span>{' '}
            <span className="text-muted-foreground">
              — install catalogs for the sites to search. You return to {originLabel(routeFrom)}{' '}
              when the installs finish.
            </span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="max-md:min-h-touch-target"
            aria-label={`Return to ${originLabel(routeFrom)}`}
            data-testid="install-handoff-return"
            onClick={returnToOrigin}
          >
            <ArrowLeft aria-hidden="true" />
            Return
          </Button>
        </div>
      ) : null}

      {syncModules.isError ? <ErrorBanner error={syncModules.error} /> : null}
      {syncCatalogs.isError ? <ErrorBanner error={syncCatalogs.error} /> : null}
      {syncModules.isSuccess ? (
        <>
          {/* [UX-AUDIT T-6] the sync-summary wall collapsed to a one-line
           * status + a <details> for the technical detail (tree SHA,
           * file counts); FAILURES stay expanded and visible. */}
          <p role="status" aria-live="polite" className="mb-1 text-sm text-muted-foreground">
            Site sync complete: {syncModules.data.summary.totalModules} sites.
          </p>
          <details className="sync-summary mb-2 text-sm text-muted-foreground" data-testid="module-sync-details">
            <summary className="cursor-pointer">Sync details</summary>
            <p className="mt-1">
              {syncModules.data.summary.registeredFiles}/{syncModules.data.summary.totalFiles}{' '}
              files registered, {syncModules.data.summary.failedFiles} failed (tree{' '}
              {syncModules.data.summary.treeSha.slice(0, 10)}).
            </p>
          </details>
          {syncModules.data.summary.failures.length > 0 ? (
            <div className="sync-failures">
              <p>
                {String(syncModules.data.summary.failures.length)} upstream-broken file(s) tolerated (excluded
                from the registry):
              </p>
              <ul aria-label="Tolerated broken site files">
                {syncModules.data.summary.failures.map((failure): ReactElement => (
                  <li key={failure.file}>
                    <code>{failure.file}</code>: {failure.error}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </>
      ) : null}
      {syncCatalogs.isSuccess ? (
        <>
          <p role="status" aria-live="polite" className="mb-1 text-sm text-muted-foreground">
            Catalog sync complete: {syncCatalogs.data.results.length} catalog(s).
          </p>
          <details className="sync-summary mb-3 text-sm text-muted-foreground" data-testid="catalog-sync-details">
            <summary className="cursor-pointer">Catalog sync details</summary>
            <p className="mt-1">
              {syncCatalogs.data.results.map((r): string => `${r.id.slice(0, 8)}: ${r.state}`).join(', ')}.
            </p>
          </details>
        </>
      ) : null}

      {/* Section wayfinding (UX audit T-1): sticky under the app header,
       * horizontally scrollable on mobile (R3 touch targets via the
       * site-chip base class), ?section= as the anchor truth. Chip
       * styling is the app-wide facet-chip pattern (ModuleFacets/
       * SiteFilterChips) — one design language. */}
      <nav
        aria-label="Settings sections"
        data-testid="settings-section-nav"
        className="sticky top-14 z-30 -mx-4 mb-4 border-b bg-background/95 px-4 py-2 backdrop-blur-sm"
      >
        <ul className="m-0 flex list-none items-center gap-1.5 overflow-x-auto p-0">
          {SETTINGS_SECTIONS.map(
            (section): ReactElement => (
              <li key={section.id}>
                <button
                  type="button"
                  data-testid={`settings-section-link-${section.id}`}
                  className={
                    currentChip === section.id
                      ? 'site-chip max-md:min-h-touch-target whitespace-nowrap rounded-full border border-transparent bg-primary px-3 py-1 text-xs font-medium text-primary-foreground transition-colors'
                      : 'site-chip max-md:min-h-touch-target whitespace-nowrap rounded-full border border-border px-3 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground'
                  }
                  aria-current={currentChip === section.id ? 'true' : undefined}
                  onClick={(): void => {
                    // PUSH (back/forward restore the jump); the facet
                    // params ride along so the registry filters survive
                    // a wayfinding hop and back.
                    navigate('settings', {
                      ...serializeModuleFilter(filter),
                      section: section.id,
                    });
                    document
                      .getElementById(settingsSectionAnchor(section.id))
                      ?.scrollIntoView?.({ behavior: motionSafeScrollBehavior(), block: 'start' });
                  }}
                >
                  {section.label}
                </button>
              </li>
            ),
          )}
        </ul>
      </nav>

      {/* Websites registry FIRST (UX audit T-2): the page's main job —
       * every site with facets + bulk controls — above the global
       * forms, so the default view is the content users come for. */}
      <div id={settingsSectionAnchor('websites')} className="scroll-mt-28" hidden={sectionHidden('websites')}>
        <h2 className="mb-2 mt-6 text-lg font-semibold">Sites ({list.length})</h2>
        <ModuleFacets
          filter={filter}
          counts={counts}
          onChange={onFacetsChange}
          resultCount={filtered.length}
          totalCount={list.length}
        />
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {filterActive
              ? `Bulk controls operate on the ${String(filtered.length)} filtered sites`
              : 'Bulk controls operate on every site'}
          </span>
          <GlobalBulkControls
            busy={bootstrapRunning}
            targetIds={filtered.map((m): string => m.id)}
            filtered={filterActive}
            scopeLabel={filterActive ? `${String(filtered.length)} filtered sites` : 'all sites'}
          />
        </div>
        {filtered.length === 0 ? (
          <EmptyState title="No sites match the filters">
            <p>No site name, id or category matches the current search and facet selection.</p>
          </EmptyState>
        ) : (
          <ListPanel
            className="module-list"
            ariaLabel="Sites"
            items={rows}
            itemKey={(row): string => (row.kind === 'header' ? `category:${row.label}` : row.module.id)}
            rowClassName="module-row"
            renderItem={(row): ReactElement =>
              row.kind === 'header' ? (
                <CategoryBulkControls
                  category={row.categories}
                  label={row.label}
                  count={row.count}
                  busy={bootstrapRunning}
                />
              ) : (
                <ModuleRow
                  module={row.module}
                  mirrorCount={row.mirrorCount}
                  siteCheck={siteCheck}
                  installProvision={installProvision}
                  onInstallStart={onInstallStart}
                  onInstallSettled={onInstallSettle}
                  forceOpen={openEditorFor === row.module.id}
                  onForceOpenHandled={(): void => setOpenEditorFor(null)}
                />
              )
            }
          />
        )}
      </div>

      <div id={settingsSectionAnchor('proxy')} className="scroll-mt-28" hidden={sectionHidden('proxy')}>
        <ProxySettingsSection />
      </div>

      {/* R4 single app-wide API token (Settings → API) */}
      <div id={settingsSectionAnchor('api-token')} className="scroll-mt-28" hidden={sectionHidden('api-token')}>
        <ApiTokenSection />
      </div>

      {/* [parity-sweep] audit M2/M4/M10/M12/M13 groups */}
      <div id={settingsSectionAnchor('performance')} className="scroll-mt-28" hidden={sectionHidden('performance')}>
        <PerformanceSection />
      </div>
      <div id={settingsSectionAnchor('retention')} className="scroll-mt-28" hidden={sectionHidden('retention')}>
        <RetentionSection />
      </div>
      <div id={settingsSectionAnchor('filename-policy')} className="scroll-mt-28" hidden={sectionHidden('filename-policy')}>
        <FilenamePolicySection />
      </div>

      <div id={settingsSectionAnchor('output')} className="scroll-mt-28" hidden={sectionHidden('output')}>
        <OutputDefaultsForm />
      </div>

      <div id={settingsSectionAnchor('favorites')} className="scroll-mt-28" hidden={sectionHidden('favorites')}>
        <FavoritesSettingsForm />
      </div>

      <div id={settingsSectionAnchor('import')} className="scroll-mt-28" hidden={sectionHidden('import')}>
        <ImportFromFmd2Card />
      </div>

      {/* [tsk-weathered-marsh-generates] the webhook settings form's
       * PERMANENT home: the welcome flow's step 3 embeds the SAME
       * component, but the surface must be reachable outside the flow
       * (webhook config was API-only on main before this) — a visible
       * section + deep-linkable ?section=webhook anchor. */}
      <div id={settingsSectionAnchor('webhook')} className="scroll-mt-28" hidden={sectionHidden('webhook')}>
        <WebhookNotifyForm surface="settings" />
      </div>

      <div id={settingsSectionAnchor('accounts')} className="scroll-mt-28" hidden={sectionHidden('accounts')}>
        <AccountsSection
          modules={list}
          onOpenCookies={(moduleId): void => {
            // Clear the whole filter so the target row is guaranteed
            // visible before the forced scroll (replace: a programmatic
            // jump, not a user filter action).
            replaceRoute('settings', {});
            setOpenEditorFor(moduleId);
          }}
        />
      </div>

      {/* Reference + troubleshooting close the page. */}
      <div id={settingsSectionAnchor('diagnostics')} className="scroll-mt-28" hidden={sectionHidden('diagnostics')}>
        <DiagnosticsSection />
      </div>
      <div id={settingsSectionAnchor('about')} className="scroll-mt-28" hidden={sectionHidden('about')}>
        <AboutSection />
      </div>
    </section>
  );
}
