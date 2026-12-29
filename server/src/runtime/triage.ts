/**
 * Triage service (D1 §2 TRIAGE — the one attention surface,
 * tsk-granite-crown-orders): a READ-SIDE aggregation that answers
 * "what needs me" from state that already exists — the §7.1 `failed`
 * job rows (their typed failure kinds + error text) joined with the
 * [site-availability] record. NO new state machine: nothing here
 * writes availability, transitions jobs outside the existing action
 * seams, or schedules anything.
 *
 * Grouping causes (fixed presentation order, all six always present):
 *
 * - `site_dead`    — the module's availability record says
 *   `unreachable`. The record IS the transport-failure accumulator
 *   (written by the ONE shared classifier from download/info traffic
 *   and the manual Check probe), so this group is exactly "the pipe
 *   already observed origin trouble" — the [site-availability] join
 *   the north-star names. A failed row here dims and cross-links to
 *   the registry availability column, but NEVER blocks its retry
 *   (D1 §3: hints dim and explain; an explicit user action always
 *   wins).
 * - `antibot`      — anti-bot / bypass-unavailable vocabulary in the
 *   failure text. HTTP 4xx deliberately writes NO availability
 *   verdict (origin alive but blocking), so text is the main signal
 *   for this class; the one availability write it does get (a GetInfo
 *   that lost its result to an anti-bot page records `unreachable`
 *   with an anti-bot reason) routes here too, never to `site_dead`.
 * - `throttled` — HTTP 429 vocabulary in the failure text.
 * - `module_broken` — the site MODULE failed, not the site (NORTHSTAR
 *   §2 TRIAGE "module breakage"): a missing event handler / unloadable
 *   module (always), Lua runtime errors and a page list the module
 *   parsed as empty (unless the site is recorded unreachable — a dead
 *   site's empty body produces those too).
 * - `engine_fault` — fmd-web's OWN side (NORTHSTAR §2 TRIAGE "engine
 *   faults"): the typed pack / engine_oom / worker_stalled kinds and
 *   engine-thread / local-filesystem failure text.
 * - `other`        — everything else (unclassified net failures).
 *
 * [error-mapping] NORTHSTAR names three families (network/anti-bot,
 * module breakage, engine faults); the shipped surface had folded the
 * latter two into `other` — and, because the availability record was
 * consulted FIRST, a module bug on a site whose record read
 * `unreachable` was filed as "Site down". The network family keeps its
 * three operator-actionable splits (dead / anti-bot / throttled); the
 * two fault families are now their own groups and are decided BEFORE
 * the availability join (see {@link classifyFailedJob}).
 *
 * Retry-all (`retryGroup`) walks the SAME classification and pushes
 * every row through the SAME per-job retry path the downloads tab
 * uses (`JobService.action(id, 'retry')` — fresh chained attempt,
 * markers resume). Per-host pacing applies to those retries exactly
 * as to fresh work (D1 §2 PIPE) BY CONSTRUCTION: the re-enqueued rows
 * re-enter the download lane, which awaits the shared per-host pacer
 * before a job's first module hop — same-host retries space ≥ the
 * pacing interval apart, never a burst. Availability is not consulted
 * on the retry path at all: a `site_dead` group retries like any
 * other.
 *
 * Superseded failures drop out of the snapshot: a `failed` row whose
 * idempotency-key chain (`<key>#<n>`) has a LIVE successor is back in
 * the pipe and no longer awaits attention (the terminal row lingers
 * until retention pruning — it must not linger in the triage groups).
 */
import { ApiError, isProxyFailureText } from '@fmd/contract';
import type { JobFailureCause, JobFailureKind } from '@fmd/contract';
import {
  TRIAGE_CAUSES,
  type FavoriteT,
  type JobActionTypeT,
  type TriageCauseT,
  type TriageCheckFailureT,
  type TriageGroupT,
  type TriageJobT,
  type TriageSnapshotResponseT,
  type TriageSiteT,
} from '../api/schemas.js';
import type { JobRecord, JobService } from '../api/services.js';
import { isAntiBotAvailabilityReason } from '../engine/facade.js';
import type { SiteAvailabilityRecord, SiteAvailabilityService } from './site-availability.js';

/** The availability surfaces the triage join needs (the service shape). */
export type TriageAvailabilitySeam = Pick<SiteAvailabilityService, 'list'>;

/** HTTP 429 family — rate limiting (checked before anti-bot: 429 is 429). */
const RATE_LIMITED_PATTERN = /\b429\b|\btoo many requests\b/i;

/** Anti-bot / bypass-unavailable vocabulary (403 answers, challenges). */
const ANTIBOT_PATTERN = /\b403\b|antibot|anti-bot|bypass|challenge|cloudflare|ddos-guard/i;

/** Failure kinds that are OUR fault, never the origin's — text is noise. */
const NON_SITE_FAILURE_KINDS: readonly JobFailureKind[] = ['pack', 'engine_oom', 'worker_stalled'];

/**
 * Unambiguous module-breakage signatures — the module CANNOT run,
 * whatever the site's health: a Lua syntax/load error, a module that
 * does not bind the event (EventNotBoundError), a module the registry
 * cannot resolve. Decided before the availability record.
 */
const MODULE_FAULT_PATTERN =
  /syntax error near|does not bind a handler|event not bound|unknown module:|module (?:\S+ )?(?:is )?(?:not found|not installed|not loaded|not registered|failed to load)/i;

/**
 * Lua RUNTIME errors ('attempt to index a nil value', a traceback
 * frame). Usually module breakage — but a dead site produces them too:
 * FMD2 modules decode the body without checking the GET (e.g.
 * PhiliaScans.lua:229 `json.decode(HTTP.Document.ToString()).chapter`
 * after a 503 / empty body → "attempt to index a nil value"). The
 * last-response signal triage has is the availability record (written
 * by the shared classifier from the module's last HTTP outcome; job
 * rows do not persist the response), so an `unreachable` record wins
 * over this family — see {@link classifyFailedJob}.
 */
const LUA_RUNTIME_PATTERN = /attempt to (?:index|call|perform arithmetic|compare|concatenate)|stack traceback|\.lua:\d+:/i;

/**
 * Engine / host-side fault vocabulary (download-lane catch-all rows
 * arrive as kind `net` with the exception text): engine-thread death,
 * wasm/heap exhaustion, LOCAL filesystem errors. Classified by origin,
 * not by errno alone: Node reports `connect EACCES` / `connect EMFILE`
 * when an egress firewall or the socket table refuses a connection —
 * a network fault — so EACCES/EMFILE count only in their filesystem
 * syscall form (`EACCES: permission denied, open '…'`). ENOSPC / EROFS
 * are filesystem-only errnos.
 */
const ENGINE_FAULT_PATTERN =
  /engine thread|worker (?:thread )?(?:exited|crashed|terminated)|out of memory|heap (?:limit|exhausted)|memory access out of bounds|\bENOSPC\b|\bEROFS\b|no space left|\b(?:EACCES|EPERM|EMFILE): [^,]*, (?:open|mkdir|rename|write|unlink|copyfile|scandir|access|rmdir|symlink|chmod|utime)\b/i;

/**
 * Weak module signals: the module RAN and produced nothing usable
 * (download-runner.ts 'GetPageNumber produced no pages', 'TaskStart
 * returned false'). A dead site can cause these too, so they rank
 * BELOW the availability record and the network vocabulary.
 */
const MODULE_SUSPECT_PATTERN = /produced no pages|TaskStart returned false|afterImageSaved returned false/i;

/** What the classifier needs for one failed row. */
export interface TriageClassificationInput {
  /** The typed §4/§7.3 kind recorded on the `→ failed` transition. */
  readonly failureKind: JobFailureKind | undefined;
  /**
   * [story 25] Where the failure came from, set at the source on the
   * `→ failed` transition. Undefined on rows recorded before it existed
   * — those keep the text classification below.
   */
  readonly failureCause?: JobFailureCause | undefined;
  /** The row's last failure text (may be absent). */
  readonly error: string | undefined;
  /** The module's LIVE availability record status (unknown when none). */
  readonly availability: 'reachable' | 'unreachable' | 'blocked' | 'unknown';
  /** The record's reason (an anti-bot `unreachable` is not a dead site). */
  readonly availabilityReason?: string | null;
}

/**
 * Group ONE failed job by cause. Pure — the single classification
 * seam shared by the snapshot and retryGroup so a group and its
 * retry-all can never disagree about membership.
 *
 * Order of authority:
 * 0. [story 25] the typed failure CAUSE set at the source (module_error
 *   → module_broken; antibot → antibot; engine/storage/policy → engine_fault;
 *   network → split by the availability record — blocked → antibot,
 *   unreachable → site_dead — then 429 → throttled, anti-bot/403
 *   vocabulary → antibot, else other). Rows without one (recorded
 *   before the column existed) take the text path below unchanged:
 * 1. the typed failure kind (pack/engine/worker faults are
 *   `engine_fault` before anything else is read — a zip error
 *   mentioning "403" in a file name must not land in anti-bot, and an
 *   OOM on a site whose record reads unreachable is still ours);
 * 2. unambiguous fault text (a module that cannot load/bind →
 *   `module_broken`, engine-thread / local-disk faults →
 *   `engine_fault`) — also before the availability join: a module
 *   that cannot run is never "Site down";
 * 3. the availability record (site_dead — the charter's join; it also
 *   beats Lua RUNTIME errors, which a dead site's empty body causes);
 * 4. Lua runtime errors on a site not recorded dead → `module_broken`;
 * 5. narrow text vocabulary for the two causes availability
 *   deliberately cannot express (4xx writes no verdict);
 * 6. weak module signals (an empty page list) → `module_broken`.
 */
export function classifyFailedJob(input: TriageClassificationInput): TriageCauseT {
  const error = input.error ?? '';
  if (input.failureKind !== undefined && NON_SITE_FAILURE_KINDS.includes(input.failureKind)) {
    return 'engine_fault';
  }
  // [proxy-blame] (lens L-05) the operator's global proxy failed: nothing
  // reached the site, so neither the site nor its module is to blame —
  // the one fix is Settings → Proxy. Read off the error text (the job
  // cause column keeps its six values; a proxy hop is typed `network`).
  if (input.failureCause !== 'antibot' && input.failureCause !== 'module_error' && isProxyFailureText(error)) {
    return 'proxy';
  }
  // [story 25] The typed cause, set where the failure happened, is the
  // authority — no text is read to decide the family. Only the network
  // family is split further (dead / blocked / throttled), by the
  // availability record and the HTTP status vocabulary, exactly as the
  // operator acts on them.
  switch (input.failureCause) {
    case 'module_error':
      return 'module_broken';
    case 'antibot':
      return 'antibot';
    // `policy`: fmd-web's own outbound policy (allow-list / private-target
    // guard / proxy host) refused the hop — nothing reached the site, and
    // the fix is this server's configuration, never the site or its module.
    case 'engine':
    case 'storage':
    case 'policy':
      return 'engine_fault';
    case 'network':
      if (input.availability === 'blocked') {
        return 'antibot';
      }
      if (input.availability === 'unreachable') {
        return isAntiBotAvailabilityReason(input.availabilityReason) ? 'antibot' : 'site_dead';
      }
      if (RATE_LIMITED_PATTERN.test(error)) {
        return 'throttled';
      }
      return ANTIBOT_PATTERN.test(error) ? 'antibot' : 'other';
    case undefined:
      break; // a row from before the typed cause: the text fallback below
  }
  if (MODULE_FAULT_PATTERN.test(error)) {
    return 'module_broken';
  }
  if (ENGINE_FAULT_PATTERN.test(error)) {
    return 'engine_fault';
  }
  if (input.availability === 'blocked') {
    return 'antibot';
  }
  if (input.availability === 'unreachable') {
    return isAntiBotAvailabilityReason(input.availabilityReason) ? 'antibot' : 'site_dead';
  }
  if (LUA_RUNTIME_PATTERN.test(error)) {
    return 'module_broken';
  }
  if (RATE_LIMITED_PATTERN.test(error)) {
    return 'throttled';
  }
  if (ANTIBOT_PATTERN.test(error)) {
    return 'antibot';
  }
  if (MODULE_SUSPECT_PATTERN.test(error)) {
    return 'module_broken';
  }
  return 'other';
}

/** Safe string field read off the opaque job payload record. */
function payloadString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The attention-row projection of one failed job row. */
function toTriageJob(job: JobRecord, titleOf?: TriageDeps['mangaTitle']): TriageJobT {
  const mangaUrl = payloadString(job.payload, 'mangaUrl');
  return {
    id: job.id,
    // payload provenance first; a create that carried no title (a deep
    // link without &title=) falls back to the followed series' title
    // (ux-mobile-a11y F08 'Unknown title')
    mangaTitle:
      payloadString(job.payload, 'mangaTitle') ??
      (mangaUrl !== null ? titleOf?.(job.moduleId, mangaUrl) ?? null : null),
    chapterName: payloadString(job.payload, 'chapterName'),
    error: job.error !== undefined && job.error !== '' ? job.error : null,
    failureKind: job.failureKind ?? 'net',
    failureCause: job.failureCause ?? null,
    updatedAt: job.updatedAt,
  };
}

/** `<key>#<n>` chain successors exist LIVE for this failed row's key? */
function hasLiveSuccessor(failed: JobRecord, liveKeys: ReadonlySet<string>): boolean {
  if (failed.idempotencyKey === undefined || failed.idempotencyKey === '') {
    return false; // keyless rows cannot be linked — they stay listed
  }
  for (const key of liveKeys) {
    if (key.startsWith(`${failed.idempotencyKey}#`)) {
      return true;
    }
  }
  return false;
}

/** The chapter identity of a download row (module + chapter link). */
function chapterIdentity(job: JobRecord): string | undefined {
  const link = job.payload['chapterLink'];
  return typeof link === 'string' && link !== '' ? `${job.moduleId}\u0000${link}` : undefined;
}

/** Newest-first site ordering name first (stable for equal names). */
function bySiteName(a: TriageSiteT, b: TriageSiteT): number {
  const an = a.siteName ?? a.moduleId;
  const bn = b.siteName ?? b.moduleId;
  return an < bn ? -1 : an > bn ? 1 : a.moduleId < b.moduleId ? -1 : 1;
}

export interface TriageDeps {
  /** The job seams the attention surface reads + retries through. */
  readonly jobs: Pick<JobService, 'list' | 'action'>;
  /**
   * The [site-availability] record join. Optional with the
   * /api/modules posture: absent → every module reads `unknown` and
   * the site_dead group stays empty (the runtime assembly always
   * wires the real one).
   */
  readonly availability?: TriageAvailabilitySeam;
  /** Registry name join (absent → siteName renders null). */
  readonly moduleName?: (moduleId: string) => string | undefined;
  /**
   * Series-title join for rows whose payload carried none (the favorite
   * for module + manga url; absent/unknown → mangaTitle stays null).
   */
  readonly mangaTitle?: (moduleId: string, mangaUrl: string) => string | undefined;
  /**
   * [check-failure] (lens L-02) The favorites, for the "Check failures"
   * list (rows carrying `lastCheckFailure`). Absent → no list.
   */
  readonly favorites?: () => readonly FavoriteT[];
  /** Clock seam (tests); default wall clock. */
  readonly now?: () => Date;
}

/** One failed row with its computed cause (the internal walk shape). */
interface ClassifiedFailure {
  readonly job: JobRecord;
  readonly cause: TriageCauseT;
}

export class TriageService {
  private readonly jobs: Pick<JobService, 'list' | 'action'>;
  private readonly availability: TriageAvailabilitySeam | undefined;
  private readonly moduleName: ((moduleId: string) => string | undefined) | undefined;
  private readonly mangaTitle: TriageDeps['mangaTitle'];
  private readonly now: () => Date;
  private readonly favorites: TriageDeps['favorites'];

  public constructor(deps: TriageDeps) {
    this.favorites = deps.favorites;
    this.jobs = deps.jobs;
    this.availability = deps.availability;
    this.moduleName = deps.moduleName;
    this.mangaTitle = deps.mangaTitle;
    this.now = deps.now ?? ((): Date => new Date());
  }

  /** GET /api/triage — every cause group (empty ones included), stable order. */
  public snapshot(): TriageSnapshotResponseT {
    const classified = this.walkFailures();
    const groups: TriageGroupT[] = TRIAGE_CAUSES.map((cause): TriageGroupT => {
      const members = classified.filter((entry): boolean => entry.cause === cause);
      return {
        cause,
        count: members.length,
        sites: this.groupBySite(members).sort(bySiteName),
      };
    });
    return {
      groups,
      failedTotal: classified.length,
      ...(this.favorites !== undefined ? { checkFailures: this.checkFailures(this.favorites()) } : {}),
      generatedAt: this.now().toISOString(),
    };
  }

  /** [check-failure] Favorites whose last check failed, newest first. */
  private checkFailures(favorites: readonly FavoriteT[]): TriageCheckFailureT[] {
    const out: TriageCheckFailureT[] = [];
    for (const favorite of favorites) {
      const failure = favorite.lastCheckFailure;
      if (failure === undefined) {
        continue;
      }
      out.push({
        favoriteId: favorite.id,
        title: favorite.title,
        moduleId: favorite.moduleId,
        siteName: this.moduleName?.(favorite.moduleId) ?? null,
        failedAt: failure.at,
        cause: failure.cause,
        error: failure.message,
        lastCheck: favorite.lastCheck,
      });
    }
    return out.sort((a, b): number => (a.failedAt < b.failedAt ? 1 : a.failedAt > b.failedAt ? -1 : 0));
  }

  /**
   * POST /api/triage/retry — the paced retry-all for ONE cause group:
   * every member row goes through the SAME per-job retry action the
   * downloads tab uses. Best-effort like bulk-action: a row that raced
   * away (retention prune, concurrent retry) is skipped, not fatal.
   * Availability is NEVER consulted here — no group is refused.
   */
  public retryGroup(cause: TriageCauseT): { cause: TriageCauseT; affected: number; jobs: JobRecord[] } {
    const action: JobActionTypeT = 'retry';
    // Counted by DISTINCT live result: a retry answered by the chapter's
    // existing live job (the one-live-job guard) or by a done job (the
    // chapter was downloaded since) adds no new download (api-surface L2:
    // "Retry all" used to turn 3 failures into 6 live jobs).
    const touched = new Map<string, JobRecord>();
    for (const { job } of this.walkFailures(cause)) {
      try {
        const result = this.jobs.action(job.id, action);
        if (result.state === 'queued' || result.state === 'running' || result.state === 'retry') {
          touched.set(result.id, result);
        }
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          continue; // row moved between the walk and the action — skip
        }
        throw error;
      }
    }
    return { cause, affected: touched.size, jobs: [...touched.values()] };
  }

  /**
   * The failed-row walk: cursor-paged `state=failed` reads, minus rows
   * superseded by a LIVE retry-chain successor, each classified once.
   * Optionally narrowed to one cause (the retry-all membership).
   */
  private walkFailures(only?: TriageCauseT): readonly ClassifiedFailure[] {
    const availability = this.availability !== undefined ? this.availability.list() : undefined;
    const { keys: liveKeys, chapters: liveChapters } = this.liveRows();
    // One entry per chapter: the newest failed row (list order is
    // newest-first within the failed tier); older failed attempts of the
    // same chapter are superseded history, not separate failures.
    const seenChapters = new Set<string>();
    const out: ClassifiedFailure[] = [];
    let cursor: string | undefined;
    // Keyset pagination (stable under inserts); retention bounds the
    // terminal set, so the walk is finite by construction.
    for (;;) {
      const page = this.jobs.list({ state: 'failed', limit: 100, ...(cursor !== undefined ? { cursor } : {}) });
      for (const job of page.jobs) {
        if (hasLiveSuccessor(job, liveKeys)) {
          continue;
        }
        const chapter = chapterIdentity(job);
        if (chapter !== undefined) {
          if (liveChapters.has(chapter) || seenChapters.has(chapter)) {
            continue;
          }
          seenChapters.add(chapter);
        }
        const record: SiteAvailabilityRecord | undefined = availability?.get(job.moduleId);
        const cause = classifyFailedJob({
          failureKind: job.failureKind,
          failureCause: job.failureCause,
          error: job.error,
          availability: record?.status ?? 'unknown',
          availabilityReason: record?.reason ?? null,
        });
        if (only === undefined || cause === only) {
          out.push({ job, cause });
        }
      }
      cursor = page.nextCursor;
      if (cursor === undefined) {
        return out;
      }
    }
  }

  /** Live-row idempotency keys + chapter identities (the successor probes for exclusions). */
  private liveRows(): { keys: ReadonlySet<string>; chapters: ReadonlySet<string> } {
    const keys = new Set<string>();
    const chapters = new Set<string>();
    const states = ['queued', 'running', 'retry'] as const;
    let cursor: string | undefined;
    for (;;) {
      const page = this.jobs.list({ states, limit: 100, ...(cursor !== undefined ? { cursor } : {}) });
      for (const job of page.jobs) {
        if (job.idempotencyKey !== undefined && job.idempotencyKey !== '') {
          keys.add(job.idempotencyKey);
        }
        const chapter = chapterIdentity(job);
        if (chapter !== undefined) {
          chapters.add(chapter);
        }
      }
      cursor = page.nextCursor;
      if (cursor === undefined) {
        return { keys, chapters };
      }
    }
  }

  /** Members → per-site buckets (insertion order = newest-first rows). */
  private groupBySite(members: readonly ClassifiedFailure[]): TriageSiteT[] {
    const availability = this.availability !== undefined ? this.availability.list() : undefined;
    const jobsBySite = new Map<string, TriageJobT[]>();
    const sites: TriageSiteT[] = [];
    for (const { job } of members) {
      let bucket = jobsBySite.get(job.moduleId);
      if (bucket === undefined) {
        bucket = [];
        jobsBySite.set(job.moduleId, bucket);
        sites.push({
          moduleId: job.moduleId,
          siteName: this.moduleName?.(job.moduleId) ?? null,
          availability: availability?.get(job.moduleId) ?? {
            status: 'unknown',
            checkedAt: null,
            reason: null,
          },
          jobs: bucket,
        });
      }
      bucket.push(toTriageJob(job, this.mangaTitle));
    }
    return sites;
  }
}
