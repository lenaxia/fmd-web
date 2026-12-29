/**
 * Headless observability (story 23): the operator learns about new
 * chapters and failed downloads WITHOUT opening the UI. Two notice
 * classes, each delivered through the ONE webhook (D1 §3 — one generic
 * JSON POST, zero channel adapters) AND published on the WS stream with
 * the same payload:
 *
 * - `chapter.new` — ONE per favorites check that found new chapters,
 *   listing them. Driven from the inbox recording seam (the engine's one
 *   detection path), so a chapter is announced exactly when it enters
 *   the inbox — once per favorite.
 * - `job.failed` — terminal download failures COALESCED per site per
 *   window (DESIGN-NORTHSTAR §2 TRIAGE: grouped, never one notification
 *   per chapter). The window opens on the site's first terminal failure
 *   and closes `windowMs` (default 15 min, the failure.digest window)
 *   later; later failures never extend it. An open window is DURABLE
 *   when a `persist` port is bound (the assembly binds app_settings
 *   `headless.jobFailedWindows`): every change rewrites the snapshot,
 *   and a restart re-arms each window for its remaining time (an
 *   expired one is delivered on the next tick) — a restart, upgrade or
 *   crash inside the window never loses the alert (operator dry run
 *   P2-1). The snapshot is cleared BEFORE the notice is emitted, so a
 *   restored window is delivered at most once.
 *
 * Every terminal failure also writes ONE structured log line with its
 * cause immediately (not coalesced): the log is the per-job record, the
 * notice is the grouped push.
 *
 * Every entry point is total: a notification path never throws into the
 * check or the lane.
 */

import { z } from 'zod';
import {
  CHAPTER_NEW_LIST_CAP,
  JOB_FAILED_SAMPLE_CAP,
  JobFailedSampleSchema,
  JobFailureCauseSchema,
  JobFailureKindSchema,
  type ChapterNewData,
  type JobFailedData,
  type JobFailedSampleT,
  type JobFailureCause,
  type JobFailureKind,
  type OperatorNoticeT,
  type WebhookEventClass,
} from '@fmd/contract';
import type { QueueJob } from '../jobs/queue/queue.js';
import { inboxChapterKey } from '../runtime/inbox.js';
import { FAILURE_DIGEST_WINDOW_MS, setTimeoutFlush, type FailureWindowTimer, type ScheduleFlush } from './digest.js';

/** The structured `event` field of the per-failure log line. */
export const JOB_FAILED_LOG_EVENT = 'job_failed';

/** app_settings key of the durable open job.failed windows. */
export const JOB_FAILED_WINDOWS_SETTING = 'headless.jobFailedWindows';

/** The inbox recording input the `chapter.new` notice is built from. */
export interface NewChaptersInput {
  readonly moduleId: string;
  readonly mangaKey: string;
  readonly mangaUrl: string;
  readonly mangaTitle?: string;
  readonly chapters: ReadonlyArray<{ readonly link: string; readonly name: string }>;
  /** Detection time (epoch ms). */
  readonly at: number;
}

/** One open job.failed window as persisted across restarts. */
export const PersistedJobFailedWindowSchema = z.object({
  moduleId: z.string().min(1),
  startedAt: z.number().int().nonnegative(),
  kinds: z.array(z.tuple([JobFailureKindSchema, z.number().int().positive()])),
  causes: z.array(z.tuple([JobFailureCauseSchema, z.number().int().positive()])),
  series: z.array(z.string()),
  sample: z.array(JobFailedSampleSchema).min(1),
  failureCount: z.number().int().positive(),
  firstError: z.string(),
  lastError: z.string(),
});
export type PersistedJobFailedWindowT = z.infer<typeof PersistedJobFailedWindowSchema>;

/** Durable store for the open windows (absent = in-memory only). */
export interface JobFailedWindowStore {
  /** The last saved snapshot (undefined / unparseable = none). */
  load(): unknown;
  save(windows: readonly PersistedJobFailedWindowT[]): void;
}

/** The app_settings binding the assembly uses (one JSON row). */
export function settingsWindowStore(store: {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
}): JobFailedWindowStore {
  return {
    load: (): unknown => {
      const raw = store.getSetting(JOB_FAILED_WINDOWS_SETTING);
      if (raw === undefined) {
        return undefined;
      }
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return undefined;
      }
    },
    save: (windows): void => {
      store.setSetting(JOB_FAILED_WINDOWS_SETTING, JSON.stringify(windows));
    },
  };
}

export interface HeadlessNoticesDeps {
  /** The notifier's fire-and-forget emit (toggle-gated there). */
  readonly emit: (event: WebhookEventClass, data: unknown) => void;
  /** The WS hub's notice publisher (absent = no WS counterpart). */
  readonly publish?: (notice: OperatorNoticeT) => void;
  /** Structured log sink for the per-failure line (module-scoped warn). */
  readonly log: (moduleId: string, message: string, fields: Record<string, unknown>) => void;
  /** Registry display name (absent = not installed). */
  readonly siteName?: (moduleId: string) => string | undefined;
  /** job.failed window length (default 15 min). */
  readonly windowMs?: number;
  readonly now?: () => number;
  readonly schedule?: ScheduleFlush;
  /** Durable open windows (restored + re-armed at construction). */
  readonly persist?: JobFailedWindowStore;
}

interface OpenFailureWindow {
  readonly moduleId: string;
  readonly startedAt: number;
  readonly kinds: Map<JobFailureKind, number>;
  readonly causes: Map<JobFailureCause, number>;
  readonly series: Set<string>;
  readonly sample: JobFailedSampleT[];
  failureCount: number;
  firstError: string;
  lastError: string;
  timer: FailureWindowTimer;
}

export class HeadlessNotices {
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly schedule: ScheduleFlush;
  private readonly windows = new Map<string, OpenFailureWindow>();

  public constructor(private readonly deps: HeadlessNoticesDeps) {
    this.windowMs = deps.windowMs ?? FAILURE_DIGEST_WINDOW_MS;
    this.now = deps.now ?? ((): number => Date.now());
    this.schedule = deps.schedule ?? setTimeoutFlush;
    this.restore();
  }

  /** One favorites check found new chapters: ONE `chapter.new` notice. */
  public chaptersFound(input: NewChaptersInput): void {
    if (input.chapters.length === 0) {
      return;
    }
    try {
      const siteName = this.deps.siteName?.(input.moduleId);
      const data: ChapterNewData = {
        moduleId: input.moduleId,
        ...(siteName !== undefined ? { siteName } : {}),
        mangaKey: input.mangaKey,
        mangaUrl: input.mangaUrl,
        ...(input.mangaTitle !== undefined && input.mangaTitle !== '' ? { mangaTitle: input.mangaTitle } : {}),
        detectedAt: new Date(input.at).toISOString(),
        chapterCount: input.chapters.length,
        chapters: input.chapters.slice(0, CHAPTER_NEW_LIST_CAP).map((chapter) => ({
          chapterKey: inboxChapterKey(input.moduleId, chapter.link),
          link: chapter.link,
          name: chapter.name,
        })),
      };
      this.notify({ event: 'chapter.new', data });
    } catch {
      // never the check's problem
    }
  }

  /**
   * One job reached `failed` (called once per terminal transition): the
   * structured log line now, the coalesced `job.failed` at window close.
   */
  public jobFailed(job: QueueJob): void {
    try {
      const payload = job.payload.type === 'download' ? job.payload : undefined;
      const moduleId = payload?.moduleId ?? '(unknown)';
      const kind: JobFailureKind = job.failureKind ?? 'net';
      const failureCause = job.failureCause;
      const error = (job.error ?? 'failed').slice(0, 500);
      const chapterLink = payload?.chapterLink ?? '';
      this.deps.log(moduleId, `download failed (${kind}) for job ${job.id}: ${error}`, {
        event: JOB_FAILED_LOG_EVENT,
        jobId: job.id,
        failureKind: kind,
        ...(failureCause !== undefined ? { failureCause } : {}),
        cause: error,
        attempts: job.attempts,
        chapterLink,
        mangaUrl: payload?.mangaUrl ?? '',
        ...(payload?.mangaTitle !== undefined ? { mangaTitle: payload.mangaTitle } : {}),
      });
      const at = job.updatedAt > 0 ? job.updatedAt : this.now();
      const sample: JobFailedSampleT = {
        jobId: job.id,
        mangaUrl: payload?.mangaUrl ?? '',
        ...(payload?.mangaTitle !== undefined ? { mangaTitle: payload.mangaTitle } : {}),
        chapterLink,
        ...(payload?.chapterName !== undefined ? { chapterName: payload.chapterName } : {}),
        failureKind: kind,
        ...(failureCause !== undefined ? { failureCause } : {}),
        error,
        failedAt: new Date(at).toISOString(),
      };
      const open = this.windows.get(moduleId);
      if (open !== undefined) {
        open.failureCount += 1;
        open.kinds.set(kind, (open.kinds.get(kind) ?? 0) + 1);
        if (failureCause !== undefined) {
          open.causes.set(failureCause, (open.causes.get(failureCause) ?? 0) + 1);
        }
        open.series.add(sample.mangaUrl);
        if (open.sample.length < JOB_FAILED_SAMPLE_CAP) {
          open.sample.push(sample);
        }
        open.lastError = error;
        this.save();
        return;
      }
      const timer = this.schedule((): void => this.flush(moduleId), this.windowMs);
      this.windows.set(moduleId, {
        moduleId,
        startedAt: this.now(),
        kinds: new Map([[kind, 1]]),
        causes: new Map(failureCause !== undefined ? [[failureCause, 1]] : []),
        series: new Set([sample.mangaUrl]),
        sample: [sample],
        failureCount: 1,
        firstError: error,
        lastError: error,
        timer,
      });
      this.save();
    } catch {
      // never the lane's problem
    }
  }

  /** Close one site's window and emit its ONE `job.failed` notice. */
  public flush(moduleId: string, at?: number): void {
    const open = this.windows.get(moduleId);
    if (open === undefined) {
      return;
    }
    open.timer.cancel();
    this.windows.delete(moduleId);
    this.save();
    try {
      const siteName = this.deps.siteName?.(moduleId);
      const data: JobFailedData = {
        moduleId,
        ...(siteName !== undefined ? { siteName } : {}),
        windowStartedAt: new Date(open.startedAt).toISOString(),
        windowEndedAt: new Date(at ?? this.now()).toISOString(),
        failureCount: open.failureCount,
        failureKinds: Object.fromEntries(open.kinds),
        failureCauses: Object.fromEntries(open.causes),
        affectedSeriesCount: open.series.size,
        sample: open.sample,
        firstError: open.firstError,
        lastError: open.lastError,
      };
      this.notify({ event: 'job.failed', data });
    } catch {
      // never the lane's problem
    }
  }

  /** Sites with an open job.failed window (test/observability seam). */
  public openSites(): readonly string[] {
    return [...this.windows.keys()].sort();
  }

  /**
   * Shutdown path: cancel every timer WITHOUT emitting. The persisted
   * snapshot is left in place, so the next boot re-arms (and delivers)
   * every window that was still open.
   */
  public dispose(): void {
    for (const open of this.windows.values()) {
      open.timer.cancel();
    }
    this.windows.clear();
  }

  private restore(): void {
    if (this.deps.persist === undefined) {
      return;
    }
    let raw: unknown;
    try {
      raw = this.deps.persist.load();
    } catch {
      return;
    }
    const parsed = z.array(PersistedJobFailedWindowSchema).safeParse(raw);
    if (!parsed.success) {
      return;
    }
    const now = this.now();
    for (const row of parsed.data) {
      if (this.windows.has(row.moduleId)) {
        continue;
      }
      const remaining = Math.max(0, row.startedAt + this.windowMs - now);
      const moduleId = row.moduleId;
      const timer = this.schedule((): void => this.flush(moduleId), remaining);
      this.windows.set(moduleId, {
        moduleId,
        startedAt: row.startedAt,
        kinds: new Map(row.kinds),
        causes: new Map(row.causes),
        series: new Set(row.series),
        sample: row.sample.slice(0, JOB_FAILED_SAMPLE_CAP),
        failureCount: row.failureCount,
        firstError: row.firstError,
        lastError: row.lastError,
        timer,
      });
    }
  }

  private save(): void {
    if (this.deps.persist === undefined) {
      return;
    }
    try {
      this.deps.persist.save(
        [...this.windows.values()].map(
          (open): PersistedJobFailedWindowT => ({
            moduleId: open.moduleId,
            startedAt: open.startedAt,
            kinds: [...open.kinds],
            causes: [...open.causes],
            series: [...open.series],
            sample: open.sample,
            failureCount: open.failureCount,
            firstError: open.firstError,
            lastError: open.lastError,
          }),
        ),
      );
    } catch {
      // a store error never reaches the lane; the window stays in memory
    }
  }

  private notify(notice: OperatorNoticeT): void {
    try {
      this.deps.publish?.(notice);
    } catch {
      // hub closed (shutdown) — the webhook still goes out
    }
    this.deps.emit(notice.event, notice.data);
  }
}
