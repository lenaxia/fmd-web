/**
 * D-22 (desktop lens): FMD2 stores a manga's status as a CODE — the
 * catalog DB and MangaInfo carry '0'..'3' (uBaseUnit.pas:230-233
 * MangaInfo_StatusCompleted/Ongoing/Hiatus/Cancelled) — and turns it
 * into a word only for display: the info pane reads
 * `cbFilterStatus.Items[StrToIntDef(Status, -1)]` and falls back to the
 * raw text (frmMain.pas:5742-5751), with the items
 * 'Completed, Ongoing, Hiatus, Cancelled' (RS_FilterStatusItems,
 * frmMain.pas:947). The rows showed the bare code ("Oda Eiichiro · 1 ·
 * 1175 chapters").
 *
 * The status FILTER is the same code: FMD2 filters with
 * `IntToStr(cbFilterStatus.ItemIndex)` (frmMain.pas:3406) against the
 * exact `status` column, so the select's values are the codes and the
 * labels are the words.
 */

/** FMD2's status items, in cbFilterStatus order (index = code). */
export const MANGA_STATUSES: readonly { readonly code: string; readonly label: string }[] = [
  { code: '0', label: 'Completed' },
  { code: '1', label: 'Ongoing' },
  { code: '2', label: 'Hiatus' },
  { code: '3', label: 'Cancelled' },
];

/** The word for a status code; any other text is shown as is (FMD2's fallback). */
export function mangaStatusLabel(status: string): string {
  const trimmed = status.trim();
  return MANGA_STATUSES.find((item): boolean => item.code === trimmed)?.label ?? status;
}

/** A `?status=` value → the filter code: a code stays, a word (older links) maps to its code. */
export function statusFilterCode(value: string): string {
  const byCode = MANGA_STATUSES.find((item): boolean => item.code === value);
  if (byCode !== undefined) return byCode.code;
  const lowered = value.trim().toLowerCase();
  return MANGA_STATUSES.find((item): boolean => item.label.toLowerCase() === lowered)?.code ?? '';
}
