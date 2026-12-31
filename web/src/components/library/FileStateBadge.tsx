/**
 * File-state badge (file-state story): the chapter/file truth pill —
 * downloaded (stat-verified on disk), missing (ledger entry, file not
 * at its recorded path), not_downloaded (no ledger entry — chapter
 * side), orphan (file under the root no ledger row claims),
 * ledger_only (in the downloaded list, but no file recorded here — an
 * FMD2 history import, a transfer, a new chapter a favorites check
 * found, a queued chapter; FMD2 paints these
 * downloaded from the ledger alone, so they are never a red 'missing').
 *
 * R3 note: the verification age rides a Tooltip on the badge AND the
 * section line above it — the tooltip is never the only path (the age
 * is visible text on the Files section header line).
 */
import type { ReactElement } from 'react';
import { cn } from 'cn';

export type FileState = 'downloaded' | 'missing' | 'not_downloaded' | 'orphan' | 'ledger_only';

const STATE_STYLES: Record<FileState, string> = {
  downloaded: 'bg-primary/10 text-primary',
  missing: 'bg-destructive/10 text-destructive',
  not_downloaded: 'bg-muted text-muted-foreground',
  orphan: 'bg-amber-500/15 text-amber-800 dark:text-amber-400',
  ledger_only: 'bg-muted text-muted-foreground',
};

const STATE_LABELS: Record<FileState, string> = {
  downloaded: 'downloaded',
  missing: 'missing',
  not_downloaded: 'not downloaded',
  orphan: 'orphan',
  ledger_only: 'no file recorded',
};

/** The ledger_only hover text (the chapter list and the Files section share it). */
export const LEDGER_ONLY_HINT =
  'Marked downloaded (an FMD2 history import, a transfer from another site, a new chapter a favorites check found, a queued download, or a file deleted from the Library), but no file for it is recorded on this server';

export function FileStateBadge(props: { state: FileState; className?: string }): ReactElement {
  return (
    <span
      data-state={props.state}
      title={props.state === 'ledger_only' ? LEDGER_ONLY_HINT : undefined}
      className={cn(
        'file-state-badge inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10px] font-medium',
        STATE_STYLES[props.state],
        props.className,
      )}
    >
      {STATE_LABELS[props.state]}
    </span>
  );
}
