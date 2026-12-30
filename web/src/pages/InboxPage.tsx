/**
 * Inbox (D1 §2 INBOX — tsk-acidic-oxbow-waits): Home as a feed of
 * WHAT ARRIVED, not a favorites list. Reverse-chronological arrivals
 * the check engine detected, one row per chapter, each row
 * individually acknowledged; the shared "Caught up" bulk action
 * stamps everything visible. Seen state is server-side per chapter
 * (chapterKey), so caught-up-on-one-device is caught-up-everywhere —
 * the documented single-user posture (D1 §4/R2).
 *
 * URL-as-truth: the ?view= param IS the view ('new' default,
 * 'archive'); the tabs are plain links, so every view is shareable,
 * reloadable and back-navigable — no component state to drift.
 *
 * The archive serves acknowledged entries for a rolling 30 days (a
 * feed, not a ledger — the downloaded-truth ledger is the Library).
 * Webhook notifications (p2) complement this surface; they never gate
 * it — the inbox is the source of truth (D1 §1).
 *
 * First-run onboarding ([salted-pintail-shines]): the empty NEW view
 * carries the welcome card (flag-gated on the ONE server-side
 * completion flag — a hint, never a gate), and ?welcome=1 takes the
 * page for the three-step flow (?step= URL truth). The API token and
 * the check cadence are deliberately NOT part of it.
 */
import { useMemo, useState, type ReactElement } from 'react';
import { Archive, Check, CheckCheck, Coffee, Download, Search } from 'lucide-react';
import { toast } from 'sonner';
import { PageHeader } from '../components/patterns/PageHeader';
import { EmptyState } from '../components/patterns/EmptyState';
import { CoverImage } from '../components/manga/CoverImage';
import { WebsiteBadge } from '../components/catalog/WebsiteBadge';
import { formatCheckedAgo as formatAgo } from '../components/AvailabilityChip';
import { FirstRunCard } from '../components/onboarding/FirstRunCard';
import { OnboardingFlow } from '../components/onboarding/OnboardingFlow';
import { coverSrc } from '../api/cover';
import { ApiError } from '../api/errors';
import {
  useAckInboxChapters,
  useCreateDownloadBatch,
  useCreateDownloadJob,
  useInbox,
  useInboxCaughtUp,
  useModules,
  useSettings,
  type InboxEntryT,
  type InboxViewT,
} from '../api/hooks';
import { routeToHash, type Route } from '../router';
import {
  groupInboxEntries,
  inboxBatchKey,
  inboxFeedItemKey,
  inboxFeedItems,
  type InboxFeedItem,
  type InboxGroup,
} from '../state/inbox-groups';
import { ListPanel, VIRTUALIZE_THRESHOLD } from '@/components/patterns/ListPanel';
import { Button } from '@/components/ui/button';
import { cn } from 'cn';

/** The one ?view= vocabulary — anything else falls back to 'new'. */
function viewFromRoute(route: Route): InboxViewT {
  return route.query['view'] === 'archive' ? 'archive' : 'new';
}

/** Segmented view tabs — plain links so the URL stays the truth. */
function ViewTabs(props: { readonly view: InboxViewT; readonly newCount: number }): ReactElement {
  const tabs: readonly { readonly view: InboxViewT; readonly label: string }[] = [
    { view: 'new', label: 'New' },
    { view: 'archive', label: 'Archive' },
  ];
  return (
    <nav aria-label="Inbox view" className="flex w-fit gap-1 rounded-lg border border-border bg-surface p-1">
      {tabs.map((tab): ReactElement => {
        const active = props.view === tab.view;
        return (
          <a
            key={tab.view}
            href={routeToHash('inbox', tab.view === 'new' ? {} : { view: tab.view })}
            data-testid={`inbox-tab-${tab.view}`}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'inline-flex min-h-touch-target items-center gap-1.5 rounded-md px-3 text-sm font-medium',
              'text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground',
              active && 'bg-surface text-foreground',
              tab.view === 'new' && 'max-md:px-2.5',
            )}
          >
            {tab.view === 'new' ? <Check aria-hidden="true" className="size-4" /> : <Archive aria-hidden="true" className="size-4" />}
            {tab.label}
            {tab.view === 'new' && props.newCount > 0 ? (
              <span
                data-testid="inbox-tab-new-count"
                className="inline-flex min-w-5 items-center justify-center rounded-full bg-primary px-1.5 py-0.5 text-[11px] leading-none font-semibold text-primary-foreground"
              >
                {props.newCount > 99 ? '99+' : String(props.newCount)}
              </span>
            ) : null}
          </a>
        );
      })}
    </nav>
  );
}

/**
 * The Inbox row's Download action (W4: an arrival is something you ACT
 * on, not only acknowledge): ONE chapter job carrying the arrival's
 * title + chapter name, so the file lands under the series' name and
 * the queue/Attention rows can name it. The server owns dedupe — an
 * already-live job or a finished chapter comes back as that job (or a
 * 409 already_downloaded), which reads as "already downloaded/queued",
 * never as a second fetch.
 */
function useInboxDownload(): {
  readonly download: (entry: InboxEntryT) => void;
  readonly pendingKey: string | undefined;
} {
  const create = useCreateDownloadJob();
  const pendingKey = create.isPending ? create.variables?.chapterLink : undefined;
  const download = (entry: InboxEntryT): void => {
    const label = entry.chapterLabel !== '' ? entry.chapterLabel : 'the chapter';
    const title = entry.mangaTitle ?? undefined;
    create.mutate(
      {
        moduleId: entry.moduleId,
        mangaUrl: entry.mangaUrl,
        chapterLink: entry.chapterLink,
        ...(title !== undefined ? { mangaTitle: title } : {}),
        ...(entry.chapterLabel !== '' ? { chapterName: entry.chapterLabel } : {}),
      },
      {
        onSuccess: (result): void => {
          if (result.job.state === 'done') {
            toast.message(`${label} is already downloaded.`);
          } else if (result.job.paused === true) {
            // the server replayed a HELD job: nothing downloads until it is resumed
            toast.message(`${label} is already in the queue, paused — resume it on Downloads.`);
          } else {
            toast.success(`Downloading ${label}${title !== undefined ? ` of ${title}` : ''} — follow it on Downloads.`);
          }
        },
        onError: (err): void => {
          if (err instanceof ApiError && err.code === 'conflict' && err.reason === 'already_downloaded') {
            toast.message(`${label} is already downloaded.`);
            return;
          }
          if (err instanceof ApiError && err.code === 'conflict') {
            // any other 409 (e.g. an idempotency-key clash) is a real refusal
            toast.error(`Couldn’t start the download of ${label}: ${err.message}`);
            return;
          }
          toast.error(`Couldn’t start the download of ${label}; try again in a moment.`);
        },
      },
    );
  };
  return { download, pendingKey };
}

/**
 * The series' "Download all" (L-07): ONE batch request for every
 * arrival of the series in the view, oldest first (the order the
 * chapters were published), keyed by the exact selection. The server
 * skips finished chapters and replays live jobs.
 */
function useInboxDownloadGroup(): {
  readonly downloadGroup: (group: InboxGroup) => void;
  readonly pendingKey: string | undefined;
} {
  const batch = useCreateDownloadBatch();
  const pendingKey = batch.isPending ? batch.variables?.mangaUrl : undefined;
  const downloadGroup = (group: InboxGroup): void => {
    const links = [...group.entries].reverse().map((entry): string => entry.chapterLink);
    const title = group.mangaTitle ?? undefined;
    const name = title ?? 'the series';
    batch.mutate(
      {
        moduleId: group.moduleId,
        mangaUrl: group.mangaUrl,
        chapters: links,
        idempotencyKey: inboxBatchKey(group.moduleId, group.mangaUrl, links),
        ...(title !== undefined ? { mangaTitle: title } : {}),
      },
      {
        onSuccess: (result): void => {
          const queued = result.jobs.filter((job): boolean => job.state !== 'done').length;
          const finished = links.length - queued;
          if (queued === 0) {
            toast.message(`Every chapter of ${name} here is already downloaded.`);
            return;
          }
          toast.success(
            `Downloading ${chapterCount(queued)} of ${name}${finished > 0 ? ` (${String(finished)} already downloaded)` : ''} — follow them on Downloads.`,
          );
        },
        onError: (err): void => {
          toast.error(`Couldn’t start the downloads of ${name}: ${err.message}`);
        },
      },
    );
  };
  return { downloadGroup, pendingKey };
}

function chapterCount(n: number): string {
  return `${String(n)} ${n === 1 ? 'chapter' : 'chapters'}`;
}

function mangaHrefOf(item: { readonly moduleId: string; readonly mangaUrl: string; readonly mangaTitle: string | null }): string {
  // the title rides the link (D-05): the manga page names the series
  // even when the site's GetInfo title is a placeholder
  return routeToHash('manga', {
    module: item.moduleId,
    url: item.mangaUrl,
    ...(item.mangaTitle !== null ? { title: item.mangaTitle } : {}),
  });
}

/** A series header (L-07): cover, title, site, how many arrived, and the
 * series-wide actions (Download all; in the new view, Seen all). */
function InboxGroupHeader(props: {
  readonly group: InboxGroup;
  readonly siteName: string;
  readonly view: InboxViewT;
  readonly onSeenAll: (group: InboxGroup) => void;
  readonly ackPending: boolean;
  readonly onDownloadAll: (group: InboxGroup) => void;
  readonly downloadPending: boolean;
}): ReactElement {
  const group = props.group;
  const title = group.mangaTitle ?? 'Unknown title';
  const count = group.entries.length;
  const href = mangaHrefOf(group);
  return (
    <div className="flex items-center gap-3 py-3" data-testid={`inbox-group-${group.mangaKey}`}>
      {/* The cover repeats the title link (same href): a tap target, not
       * a second tab stop or announcement (story 28). */}
      <a href={href} className="flex min-h-touch-target shrink-0 items-center" tabIndex={-1} aria-hidden="true">
        <CoverImage
          src={coverSrc(group.moduleId, group.coverLink ?? undefined) ?? ''}
          alt={`${title} cover`}
          testId={`inbox-group-cover-${group.mangaKey}`}
          className="size-12 rounded-md sm:size-14"
        />
      </a>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h3 className="m-0 min-w-0 truncate text-sm font-semibold">
          {/* block: an inline link kept its full-title box past the h3's
           * clip, over the Download all button (axe target-size). */}
          <a href={href} className="block truncate underline-offset-2 hover:underline" data-testid={`inbox-group-title-${group.mangaKey}`}>
            {title}
          </a>
        </h3>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <WebsiteBadge siteName={props.siteName} siteId={group.moduleId} />
          <span className="text-xs text-muted-foreground" data-testid={`inbox-group-count-${group.mangaKey}`}>
            {props.view === 'new' ? `${String(count)} new` : `${String(count)} seen`}
          </span>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-md:min-h-touch-target max-md:min-w-touch-target"
          aria-label={`Download all ${chapterCount(count)} of ${title}`}
          disabled={props.downloadPending}
          onClick={(): void => {
            props.onDownloadAll(group);
          }}
          data-testid={`inbox-group-download-${group.mangaKey}`}
        >
          <Download aria-hidden="true" />
          <span className="max-md:hidden">Download all</span>
        </Button>
        {props.view === 'new' ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-touch-target max-md:min-w-touch-target"
            aria-label={`Seen all: ${title} — ${chapterCount(count)}`}
            disabled={props.ackPending}
            onClick={(): void => {
              props.onSeenAll(group);
            }}
            data-testid={`inbox-group-ack-${group.mangaKey}`}
          >
            <CheckCheck aria-hidden="true" />
            <span className="max-md:hidden">Seen all</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** One arrival row inside its series: the chapter label (opens the
 * manga page), arrival time, Download, and in the new view the
 * per-chapter acknowledge button. Mobile-first: every control on the
 * touch token. */
function InboxRow(props: {
  readonly entry: InboxEntryT;
  readonly view: InboxViewT;
  readonly onAcknowledge: (chapterKey: string, label: string) => void;
  readonly ackPending: boolean;
  readonly onDownload: (entry: InboxEntryT) => void;
  readonly downloadPending: boolean;
}): ReactElement {
  const entry = props.entry;
  const title = entry.mangaTitle ?? 'Unknown title';
  const chapter = entry.chapterLabel !== '' ? entry.chapterLabel : 'chapter';
  return (
    <div className="flex items-center gap-3 py-2 pl-4 sm:pl-[4.25rem]">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <a
          href={mangaHrefOf(entry)}
          className="min-w-0 truncate text-sm underline-offset-2 hover:underline"
          data-testid={`inbox-chapter-${entry.chapterKey}`}
        >
          {entry.chapterLabel !== '' ? entry.chapterLabel : entry.chapterLink}
        </a>
        <span className="text-xs text-muted-foreground">
          {props.view === 'archive' && entry.seenAt !== null
            ? `seen ${formatAgo(entry.seenAt)}`
            : formatAgo(entry.detectedAt)}
        </span>
      </div>
      <div className="flex shrink-0 items-start gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-md:min-h-touch-target max-md:min-w-touch-target"
          aria-label={`Download ${title} — ${chapter}`}
          disabled={props.downloadPending}
          onClick={(): void => {
            props.onDownload(entry);
          }}
          data-testid={`inbox-download-${entry.chapterKey}`}
        >
          <Download aria-hidden="true" />
          <span className="max-md:hidden">Download</span>
        </Button>
        {props.view === 'new' ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-md:min-h-touch-target max-md:min-w-touch-target"
            // Label-in-name (WCAG 2.5.3): the name starts with the visible "Seen".
            aria-label={`Seen: ${title} — ${chapter}`}
            disabled={props.ackPending}
            onClick={(): void => {
              props.onAcknowledge(entry.chapterKey, entry.chapterLabel);
            }}
            data-testid={`inbox-ack-${entry.chapterKey}`}
          >
            <Check aria-hidden="true" />
            <span className="max-md:hidden">Seen</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** The healthy state: explicit, and it celebrates being caught up. */
function CaughtUpEmpty(): ReactElement {
  return (
    <div
      className="flex flex-col items-center gap-3 rounded-lg border border-border bg-surface px-6 py-14 text-center"
      data-testid="inbox-empty"
    >
      <span className="text-muted-foreground" aria-hidden="true">
        <Coffee className="size-10" />
      </span>
      <h3 className="text-lg font-semibold">You're all caught up.</h3>
      <p className="max-w-md text-sm text-muted-foreground">
        Nothing new has arrived since you last looked. The scheduler keeps checking whether or not
        this page is open — new chapters will land here the moment the pipe finds them.
      </p>
      {/* R7 (tsk-remote-papaya-folds): W4's exit is an ACTION, never
       * prose alone — Browse is the workflow's documented next step
       * once the feed is clear ("exit: Browse when you want something
       * new"), and the caught-up card names it as a link. */}
      <a
        href={routeToHash('browse', {})}
        data-testid="inbox-empty-browse"
        className="inline-flex min-h-touch-target items-center gap-1.5 rounded-md border border-border px-3 text-sm font-medium transition-colors hover:bg-surface-hover"
      >
        <Search aria-hidden="true" className="size-4" />
        Browse for something new
      </a>
    </div>
  );
}

export function InboxPage(props: { readonly route: Route }): ReactElement {
  const view = viewFromRoute(props.route);
  const inbox = useInbox(view);
  const modules = useModules();
  const ack = useAckInboxChapters();
  const caughtUp = useInboxCaughtUp();
  const settings = useSettings();
  const inboxDownload = useInboxDownload();
  const groupDownload = useInboxDownloadGroup();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  // The welcome flow ([salted-pintail-shines]) is URL truth: ?welcome=1
  // takes the page (steps ride ?step=); closing it returns the feed.
  // Re-openable from Settings regardless of the completion flag, and
  // never shown unless asked for — the FIRST-RUN CARD on the empty
  // inbox is the only uninvited surface, and it retires with the flag.
  const welcomeOpen = props.route.query['welcome'] === '1';
  const showFirstRunCard =
    !welcomeOpen &&
    view === 'new' &&
    settings.data?.onboarding?.completed === false;

  const moduleNames = useMemo((): Map<string, string> => {
    const map = new Map<string, string>();
    for (const module of modules.data?.modules ?? []) {
      map.set(module.id, module.name);
    }
    return map;
  }, [modules.data]);

  const onAcknowledge = (chapterKey: string, label: string): void => {
    ack.mutate([chapterKey], {
      onSuccess: (result): void => {
        if (result.acknowledged === 0) {
          // raced away (already seen elsewhere/another device) — the
          // feed refresh makes the row vanish; no error posture.
          return;
        }
        toast.success(`Marked ${label !== '' ? label : 'chapter'} as seen.`);
      },
      onError: (): void => {
        toast.error('Acknowledging the chapter failed; try again in a moment.');
      },
    });
  };

  const onSeenAll = (group: InboxGroup): void => {
    const name = group.mangaTitle ?? 'the series';
    ack.mutate(
      group.entries.map((entry): string => entry.chapterKey),
      {
        onSuccess: (result): void => {
          if (result.acknowledged === 0) {
            return;
          }
          toast.success(`Marked ${chapterCount(result.acknowledged)} of ${name} as seen.`);
        },
        onError: (): void => {
          toast.error('Acknowledging the chapters failed; try again in a moment.');
        },
      },
    );
  };

  const onCaughtUp = (): void => {
    caughtUp.mutate(undefined, {
      onSuccess: (result): void => {
        toast.success(
          result.acknowledged === 0
            ? 'Already caught up — nothing new to mark.'
            : `Caught up — ${String(result.acknowledged)} ${result.acknowledged === 1 ? 'chapter' : 'chapters'} marked as seen.`,
        );
      },
      onError: (): void => {
        toast.error('Caught-up failed; try again in a moment.');
      },
    });
  };

  const newCount = inbox.data?.newCount ?? 0;
  const entries = useMemo((): readonly InboxEntryT[] => inbox.data?.entries ?? [], [inbox.data]);
  const groups = useMemo((): InboxGroup[] => groupInboxEntries(entries), [entries]);
  const feedItems = useMemo((): InboxFeedItem[] => inboxFeedItems(groups, expanded), [groups, expanded]);
  const siteNameOf = (moduleId: string): string => moduleNames.get(moduleId) ?? moduleId;

  const renderFeedItem = (item: InboxFeedItem): ReactElement => {
    switch (item.kind) {
      case 'group':
        return (
          <InboxGroupHeader
            group={item.group}
            siteName={siteNameOf(item.group.moduleId)}
            view={view}
            onSeenAll={onSeenAll}
            ackPending={ack.isPending}
            onDownloadAll={groupDownload.downloadGroup}
            downloadPending={groupDownload.pendingKey === item.group.mangaUrl}
          />
        );
      case 'entry':
        return (
          <InboxRow
            entry={item.entry}
            view={view}
            onAcknowledge={onAcknowledge}
            ackPending={ack.isPending}
            onDownload={inboxDownload.download}
            downloadPending={inboxDownload.pendingKey === item.entry.chapterLink}
          />
        );
      case 'more':
        return (
          <div className="py-2 pl-4 sm:pl-[4.25rem]">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-md:min-h-touch-target"
              data-testid={`inbox-group-more-${item.group.mangaKey}`}
              onClick={(): void => {
                setExpanded((prev): ReadonlySet<string> => new Set([...prev, item.group.mangaKey]));
              }}
            >
              Show all {String(item.group.entries.length)} ({String(item.hidden)} more)
            </Button>
          </div>
        );
    }
  };

  // The welcome flow owns the page while open (the tabs/feed resume
  // the moment it closes — the feed data stays cached underneath).
  if (welcomeOpen) {
    return (
      <>
        <PageHeader
          title="Inbox"
          description="What arrived — new chapters the pipe found, grouped by series, newest first. Caught up here is caught up on every device."
        />
        <OnboardingFlow route={props.route} />
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Inbox"
        description="What arrived — new chapters the pipe found, grouped by series, newest first. Caught up here is caught up on every device."
        actions={
          view === 'new' ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-touch-target"
              disabled={caughtUp.isPending || newCount === 0}
              onClick={onCaughtUp}
              data-testid="inbox-caught-up"
            >
              <CheckCheck aria-hidden="true" className={caughtUp.isPending ? 'animate-pulse' : undefined} />
              Caught up
            </Button>
          ) : undefined
        }
      />
      <div className="mb-4">
        <ViewTabs view={view} newCount={newCount} />
      </div>
      {inbox.isPending ? (
        <p className="text-sm text-muted-foreground" data-testid="inbox-loading">Loading the feed…</p>
      ) : inbox.isError ? (
        <div
          className="rounded-lg border border-border bg-surface p-5 text-sm text-muted-foreground"
          data-testid="inbox-error"
        >
          <p>The inbox could not be loaded ({inbox.error.message}).</p>
          <Button type="button" variant="outline" size="sm" className="mt-3" onClick={(): void => { void inbox.refetch(); }}>
            Try again
          </Button>
        </div>
      ) : entries.length === 0 && view === 'new' ? (
        <>
          {showFirstRunCard ? <FirstRunCard /> : null}
          <CaughtUpEmpty />
        </>
      ) : entries.length === 0 ? (
        <EmptyState title="Nothing in the archive.">
          <p>
            Acknowledged chapters stay here for 30 days — mark arrivals as seen and they will
            collect on this tab.
          </p>
        </EmptyState>
      ) : (
        <ListPanel
          items={feedItems}
          itemKey={inboxFeedItemKey}
          renderItem={renderFeedItem}
          ariaLabel={view === 'new' ? 'New arrivals' : 'Acknowledged arrivals'}
          testId="inbox-feed"
          // the virtualized branch draws its own bordered scroll box
          className={
            feedItems.length > VIRTUALIZE_THRESHOLD ? 'm-0 bg-surface p-0' : 'm-0 rounded-lg border border-border bg-surface p-0'
          }
          rowClassName="px-3"
          viewportHeight="max-h-[75vh]"
          estimateSize={(index): number => (feedItems[index]?.kind === 'group' ? 80 : 60)}
          liProps={(item): { readonly 'data-testid': string } => ({
            'data-testid':
              item.kind === 'entry'
                ? `inbox-entry-${item.entry.chapterKey}`
                : item.kind === 'group'
                  ? `inbox-group-row-${item.group.mangaKey}`
                  : `inbox-group-more-row-${item.group.mangaKey}`,
          })}
        />
      )}
      {view === 'new' && entries.length > 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">
          {newCount === 1
            ? '1 chapter waiting — acknowledge it individually or catch up in one go.'
            : `${String(newCount)} chapters waiting — acknowledge individually or catch up in one go.`}
        </p>
      ) : null}
    </>
  );
}
