/**
 * Headless health alerts (story 72, GAP-C): a webhook-only operator
 * learns that scheduled favorites checks stopped — without reading the
 * log or scraping GET /api/metrics. Two causes, each an EPISODE:
 *
 * - `db_unavailable` — the favorites scheduler could not list the
 *   favorites for {@link DB_FAILURE_ALERT_PASSES} passes in a row (it
 *   retries every 60 s, so ≈ 2 min; one SQLITE_BUSY blip never alerts).
 *   This also covers a database that fails from boot, where the stall
 *   watchdog has nothing scheduled to judge. Recovered on the first pass
 *   that lists again.
 * - `scheduler_stalled` — the story-68 watchdog: favorites are scheduled
 *   and no scheduled check has started for 3 × the interval (+ jitter).
 *   A stall whose passes are failing to list IS the database episode
 *   (one incident = one pair of events, not two). Recovered on the next
 *   scheduled check start (or the watchdog's cleared verdict).
 *
 * Rate limit: ONE `health.degraded` when the episode opens and ONE
 * `health.recovered` when it closes; nothing in between, however long it
 * lasts. Open episodes are DURABLE when a `persist` port is bound (the
 * assembly binds app_settings `webhook.healthEpisodes`): a restart inside
 * the episode does not send a second `health.degraded`, and the recovery
 * the restarted process observes still sends the one `health.recovered`.
 * The snapshot is written BEFORE the event is emitted. (If the database
 * being down is the very cause, the snapshot write can fail too: the
 * episode then lives in memory only, and a restart may repeat its
 * `health.degraded`.)
 *
 * Every entry point is total: an alert path never throws into the loop.
 */

import { z } from 'zod';
import {
  HealthCauseSchema,
  type HealthCauseT,
  type HealthDegradedDataT,
  type HealthRecoveredDataT,
  type WebhookEventClass,
} from '@fmd/contract';

/** app_settings key of the durable open health episodes. */
export const HEALTH_EPISODES_SETTING = 'webhook.healthEpisodes';

/** Consecutive failed listing passes that make a database episode. */
export const DB_FAILURE_ALERT_PASSES = 3;

export const PersistedHealthEpisodeSchema = z.object({
  cause: HealthCauseSchema,
  since: z.number().int().nonnegative(),
});
export type PersistedHealthEpisodeT = z.infer<typeof PersistedHealthEpisodeSchema>;

/** Durable store for the open episodes (absent = in-memory only). */
export interface HealthEpisodeStore {
  load(): unknown;
  save(episodes: readonly PersistedHealthEpisodeT[]): void;
}

/** The app_settings binding the assembly uses (one JSON row). */
export function settingsHealthEpisodeStore(store: {
  getSetting(key: string): string | undefined;
  setSetting(key: string, value: string): void;
}): HealthEpisodeStore {
  return {
    load: (): unknown => {
      const raw = store.getSetting(HEALTH_EPISODES_SETTING);
      if (raw === undefined) {
        return undefined;
      }
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        return undefined;
      }
    },
    save: (episodes): void => {
      store.setSetting(HEALTH_EPISODES_SETTING, JSON.stringify(episodes));
    },
  };
}

/** The scheduler state a stall verdict carries (SchedulerHealth subset). */
export interface StallSnapshot {
  readonly lastCheckAt: number | undefined;
  readonly thresholdMs: number | undefined;
  readonly listFailures: number;
}

export interface HealthAlertsDeps {
  /** The notifier's fire-and-forget emit (toggle-gated there). */
  readonly emit: (event: WebhookEventClass, data: unknown) => void;
  readonly now?: () => number;
  readonly persist?: HealthEpisodeStore;
  /** Failed passes that open a database episode (default {@link DB_FAILURE_ALERT_PASSES}). */
  readonly dbFailurePasses?: number;
}

export class HealthAlerts {
  private readonly now: () => number;
  private readonly dbFailurePasses: number;
  private readonly open = new Map<HealthCauseT, number>();
  /** Start of the current failed-listing streak (undefined = none). */
  private streakSince: number | undefined;

  public constructor(private readonly deps: HealthAlertsDeps) {
    this.now = deps.now ?? ((): number => Date.now());
    this.dbFailurePasses = Math.max(1, deps.dbFailurePasses ?? DB_FAILURE_ALERT_PASSES);
    this.restore();
  }

  /** One scheduler pass could not list the favorites (every pass). */
  public listFailed(info: { readonly failedPasses: number; readonly error: unknown }): void {
    try {
      const now = this.now();
      if (info.failedPasses <= 1 || this.streakSince === undefined) {
        this.streakSince = now;
      }
      if (info.failedPasses >= this.dbFailurePasses) {
        this.degraded('db_unavailable', this.streakSince, {
          message: `the favorites scheduler could not read the favorites from the database for ${String(info.failedPasses)} passes in a row: ${errorText(info.error)}`,
          failedPasses: info.failedPasses,
        });
      }
    } catch {
      // never the scheduler's problem
    }
  }

  /** One scheduler pass listed the favorites (every pass). */
  public listSucceeded(): void {
    this.streakSince = undefined;
    this.recovered('db_unavailable', 'the favorites scheduler reads the favorites from the database again');
  }

  /** The stall watchdog's verdict (fires once per stall). */
  public stalled(health: StallSnapshot): void {
    try {
      if (health.listFailures > 0) {
        // The passes fail to list: the same incident as the database episode.
        this.degraded('db_unavailable', this.streakSince ?? this.now(), {
          message: `the favorites scheduler has not run a scheduled check for ${minutes(health.thresholdMs)} min: the last ${String(health.listFailures)} pass(es) could not read the favorites from the database`,
          failedPasses: health.listFailures,
          ...stallFields(health),
        });
        return;
      }
      const since =
        health.lastCheckAt ?? (health.thresholdMs !== undefined ? this.now() - health.thresholdMs : this.now());
      this.degraded('scheduler_stalled', since, {
        message: `no scheduled favorites check has started for ${minutes(health.thresholdMs)} min (3 × the interval + jitter): the favorites scheduler looks stalled`,
        failedPasses: 0,
        ...stallFields(health),
      });
    } catch {
      // never the watchdog's problem
    }
  }

  /** A scheduled check started, or the watchdog cleared the stall. */
  public checksRunning(): void {
    this.recovered('scheduler_stalled', 'scheduled favorites checks are running again');
  }

  /** Causes with an open episode (test/observability seam). */
  public openCauses(): readonly HealthCauseT[] {
    return [...this.open.keys()].sort();
  }

  private degraded(
    cause: HealthCauseT,
    since: number,
    fields: Pick<HealthDegradedDataT, 'message' | 'failedPasses' | 'thresholdMs'> & { readonly lastCheckAt?: number },
  ): void {
    if (this.open.has(cause)) {
      return;
    }
    this.open.set(cause, since);
    this.save();
    const data: HealthDegradedDataT = {
      cause,
      since: new Date(since).toISOString(),
      detectedAt: new Date(this.now()).toISOString(),
      message: fields.message,
      failedPasses: fields.failedPasses,
      ...(fields.lastCheckAt !== undefined ? { lastCheckAt: new Date(fields.lastCheckAt).toISOString() } : {}),
      ...(fields.thresholdMs !== undefined ? { thresholdMs: fields.thresholdMs } : {}),
    };
    this.deps.emit('health.degraded', data);
  }

  private recovered(cause: HealthCauseT, message: string): void {
    try {
      const since = this.open.get(cause);
      if (since === undefined) {
        return;
      }
      this.open.delete(cause);
      this.save();
      const now = this.now();
      const data: HealthRecoveredDataT = {
        cause,
        since: new Date(since).toISOString(),
        recoveredAt: new Date(now).toISOString(),
        durationMs: Math.max(0, Math.round(now - since)),
        message,
      };
      this.deps.emit('health.recovered', data);
    } catch {
      // never the scheduler's problem
    }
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
    const parsed = z.array(PersistedHealthEpisodeSchema).safeParse(raw);
    if (!parsed.success) {
      return;
    }
    for (const row of parsed.data) {
      if (!this.open.has(row.cause)) {
        this.open.set(row.cause, row.since);
      }
    }
  }

  private save(): void {
    if (this.deps.persist === undefined) {
      return;
    }
    try {
      this.deps.persist.save(
        [...this.open.entries()].map(([cause, since]): PersistedHealthEpisodeT => ({ cause, since })),
      );
    } catch {
      // a store error (the database may be the cause) keeps the episode in memory
    }
  }
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

function minutes(ms: number | undefined): string {
  return String(Math.round((ms ?? 0) / 60_000));
}

function stallFields(health: StallSnapshot): { readonly lastCheckAt?: number; readonly thresholdMs?: number } {
  return {
    ...(health.lastCheckAt !== undefined ? { lastCheckAt: health.lastCheckAt } : {}),
    ...(health.thresholdMs !== undefined && health.thresholdMs > 0 ? { thresholdMs: Math.round(health.thresholdMs) } : {}),
  };
}
