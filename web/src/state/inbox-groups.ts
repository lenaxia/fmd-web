/**
 * Inbox grouping (L-07): a big check (999 new chapters after a site
 * transfer) used to flood the feed with one flat, unvirtualized row per
 * chapter. The feed now groups arrivals by SERIES (`mangaKey`, the
 * favorite id), one header per series with its bulk actions, and a long
 * series collapses to its newest few rows until expanded.
 *
 * Order is the server's (`GET /api/inbox`: detection time DESC, then
 * the arrival sequence DESC — the chapter-list position, newest first).
 * Grouping keeps it: series appear in the order of their newest
 * arrival, and rows inside a series keep the server order. Nothing here
 * re-sorts by label text (that was the "1203 mid-list" bug).
 */
import type { InboxEntryT } from '../api/hooks';

/** Rows a collapsed series shows before its "Show all" row. */
export const INBOX_GROUP_PREVIEW = 5;

export interface InboxGroup {
  readonly mangaKey: string;
  readonly moduleId: string;
  readonly mangaUrl: string;
  readonly mangaTitle: string | null;
  readonly coverLink: string | null;
  /** Newest first (the server order). */
  readonly entries: readonly InboxEntryT[];
}

/** Group by series in first-appearance (newest-arrival) order. */
export function groupInboxEntries(entries: readonly InboxEntryT[]): InboxGroup[] {
  const groups = new Map<string, { head: InboxEntryT; entries: InboxEntryT[] }>();
  for (const entry of entries) {
    const group = groups.get(entry.mangaKey);
    if (group === undefined) {
      groups.set(entry.mangaKey, { head: entry, entries: [entry] });
    } else {
      group.entries.push(entry);
    }
  }
  return [...groups.values()].map(({ head, entries: rows }): InboxGroup => ({
    mangaKey: head.mangaKey,
    moduleId: head.moduleId,
    mangaUrl: head.mangaUrl,
    // the newest snapshot that carries one (a later check may have learned it)
    mangaTitle: rows.find((row): boolean => row.mangaTitle !== null)?.mangaTitle ?? null,
    coverLink: rows.find((row): boolean => row.coverLink !== null)?.coverLink ?? null,
    entries: rows,
  }));
}

/** One rendered feed row: a series header, a chapter, or a "show all" toggle. */
export type InboxFeedItem =
  | { readonly kind: 'group'; readonly group: InboxGroup }
  | { readonly kind: 'entry'; readonly group: InboxGroup; readonly entry: InboxEntryT }
  | { readonly kind: 'more'; readonly group: InboxGroup; readonly hidden: number };

/**
 * Flatten the groups into the one list the (virtualizing) ListPanel
 * renders. A series with more than {@link INBOX_GROUP_PREVIEW} rows shows
 * its newest ones plus a "more" row unless its key is in `expanded`.
 */
export function inboxFeedItems(groups: readonly InboxGroup[], expanded: ReadonlySet<string>): InboxFeedItem[] {
  const items: InboxFeedItem[] = [];
  for (const group of groups) {
    items.push({ kind: 'group', group });
    const open = expanded.has(group.mangaKey) || group.entries.length <= INBOX_GROUP_PREVIEW;
    const shown = open ? group.entries : group.entries.slice(0, INBOX_GROUP_PREVIEW);
    for (const entry of shown) {
      items.push({ kind: 'entry', group, entry });
    }
    if (!open) {
      items.push({ kind: 'more', group, hidden: group.entries.length - shown.length });
    }
  }
  return items;
}

export function inboxFeedItemKey(item: InboxFeedItem): string {
  switch (item.kind) {
    case 'group':
      return `group:${item.group.mangaKey}`;
    case 'entry':
      return `entry:${item.entry.chapterKey}`;
    case 'more':
      return `more:${item.group.mangaKey}`;
  }
}

/**
 * Batch idempotency key for a series' "Download all" in the Inbox:
 * FNV-1a over (module, manga, the exact chapter links). A double-click
 * replays the same jobs; a later click with a different set of new
 * chapters is a different batch (never a 409 against the old one).
 */
export function inboxBatchKey(moduleId: string, mangaUrl: string, chapterLinks: readonly string[]): string {
  let hash = 0x811c9dc5;
  for (const part of [moduleId, mangaUrl, ...chapterLinks]) {
    for (let i = 0; i < part.length; i += 1) {
      hash ^= part.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    hash ^= 0x0a;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `inbox-download:${hash.toString(16)}`;
}
