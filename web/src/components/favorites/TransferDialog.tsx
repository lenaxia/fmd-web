/**
 * TransferDialog (favorites-parity): the frmTransferFavorites ADAPT for
 * ONE favorite (the row-menu entry point): target-site picker, the
 * valid/invalid mapping preview (catalog title match + GetInfo dry-run
 * — reasons: no-catalog / not-found / get-info-failed) and the
 * clear-downloaded-chapter-list-and-reload checkbox (tag-100 re-ingest
 * of the live target-site list). Either way the target's live list is
 * seeded as known server-side ([transfer-seed], lens L-01) and the
 * dialog says so.
 */
import { useRef, useState, type ReactElement } from 'react';
import { ArrowRightLeft, Search } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ErrorBanner } from '@/components/patterns/ErrorBanner';
import { InstallCatalogsHandoff } from '@/components/catalog/InstallCatalogsHandoff';
import { TargetSitePicker } from './TargetSitePicker';
import {
  useTransferFavorite,
  useTransferPreview,
  type FavoriteT,
  type FavoriteTransferPreviewT,
} from '../../api/hooks';
import type { ModuleSummaryT } from '../../api/hooks';
import type { ApiError } from '../../api/errors';

function previewReasonText(reason: string | undefined): string {
  switch (reason) {
    case 'no-catalog':
      return 'no catalog installed for the target site';
    case 'get-info-failed':
      return 'the target link did not resolve live (GetInfo failed)';
    case 'not-found':
      return 'the title was not found on the target site';
    default:
      return 'no mapping';
  }
}

export function TransferDialog(props: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly favorite: FavoriteT | null;
  /** Candidate target modules (the enabled site list). */
  readonly modules: readonly ModuleSummaryT[];
  readonly onTransferred: () => void;
}): ReactElement {
  const { open, onClose, favorite, modules, onTransferred } = props;
  const [targetModuleId, setTargetModuleId] = useState('');
  const [clearDownloadedList, setClearDownloadedList] = useState(false);
  const [preview, setPreview] = useState<FavoriteTransferPreviewT | null>(null);
  const previewQuery = useTransferPreview();
  const transfer = useTransferFavorite();

  // [1.0 battery desktop NEW-V1] Picking a target fires a preview and
  // "Check mapping" used to fire a second one; TanStack runs per-call
  // callbacks for the LATEST call only, so a transient failure of the
  // second request threw away the first one's valid mapping. Each result
  // is now kept if it answers the CURRENT target, and a target whose
  // preview is already resolving is not asked twice (one GetInfo).
  const currentTarget = useRef('');
  const resolving = useRef<string | null>(null);
  const [previewError, setPreviewError] = useState<ApiError | null>(null);

  const runPreview = (moduleId: string): void => {
    currentTarget.current = moduleId;
    setTargetModuleId(moduleId);
    if (moduleId === '' || favorite === null) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    if (resolving.current === moduleId) {
      return;
    }
    setPreview(null);
    setPreviewError(null);
    resolving.current = moduleId;
    previewQuery
      .mutateAsync({ id: favorite.id, targetModuleId: moduleId })
      .then(
        (result): void => {
          if (currentTarget.current === moduleId) {
            setPreview(result);
            setPreviewError(null);
          }
        },
        (error: ApiError): void => {
          if (currentTarget.current === moduleId) {
            setPreviewError(error);
          }
        },
      )
      .finally((): void => {
        if (resolving.current === moduleId) {
          resolving.current = null;
        }
      });
  };

  const close = (): void => {
    setTargetModuleId('');
    currentTarget.current = '';
    resolving.current = null;
    setPreview(null);
    setPreviewError(null);
    setClearDownloadedList(false);
    previewQuery.reset();
    transfer.reset();
    onClose();
  };

  const apply = (): void => {
    if (preview === null || !preview.valid) {
      return;
    }
    transfer.mutate(
      {
        id: favorite?.id ?? "",
        targetModuleId,
        clearDownloadedList,
      },
      {
        onSuccess: (result): void => {
          // [1.0 battery DSK-09] the move used to close the dialog silently
          const site = modules.find((m): boolean => m.id === targetModuleId)?.name ?? 'the new site';
          const title = result.favorite.title ?? favorite?.title ?? favorite?.url ?? 'The favorite';
          toast.success(`${title} moved to ${site}.`);
          onTransferred();
          close();
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={(next): void => { if (!next) close(); }}>
      <DialogContent className="transfer-dialog" data-testid="transfer-dialog">
        <DialogHeader>
          <DialogTitle>
            Transfer site: {favorite?.title ?? favorite?.url ?? ""}
          </DialogTitle>
          <DialogDescription>
            Pick the target site; the title is matched against its
            catalog and verified with a live preview before anything moves.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-3 py-1">
          <TargetSitePicker
            modules={modules}
            excludeModuleId={favorite?.moduleId}
            value={targetModuleId}
            onChange={runPreview}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-fit"
            disabled={targetModuleId === ''}
            data-testid="transfer-preview-button"
            onClick={(): void => runPreview(targetModuleId)}
          >
            <Search aria-hidden="true" />
            Check mapping
          </Button>

          {previewQuery.isPending && preview === null ? (
            <p role="status" className="text-sm text-muted-foreground" data-testid="transfer-preview-loading">
              Resolving the title on the target site…
            </p>
          ) : null}
          {previewError !== null && preview === null ? (
            <ErrorBanner error={previewError} />
          ) : null}
          {preview !== null ? (
            <div
              role="status"
              data-testid={`transfer-preview-${preview.valid ? 'valid' : 'invalid'}`}
              className="rounded-md border px-3 py-2 text-sm"
            >
              {preview.valid ? (
                <>
                  <p className="font-medium text-primary">
                    Valid mapping found
                  </p>
                  <p className="break-all text-muted-foreground" data-testid="transfer-preview-url">
                    {preview.matchedTitle} → {preview.targetUrl}
                  </p>
                </>
              ) : (
                <>
                  <p className="font-medium text-destructive" data-testid="transfer-preview-reason">
                    Invalid mapping: {previewReasonText(preview.reason)}
                  </p>
                  {/* [cozy-piano-verifies] I2 — no dead end: the
                   * no-catalog reason carries its remedy as an action
                   * (the install hand-off; R5 returns you here once the
                   * target site's catalog is installed). */}
                  {preview.reason === 'no-catalog' ? (
                    <div className="mt-1.5 flex flex-wrap gap-2">
                      <InstallCatalogsHandoff variant="ghost" className="h-6 rounded-full px-2 text-xs" />
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          <label className="flex items-center gap-2 text-sm max-md:min-h-touch-target" data-testid="transfer-clear-label">
            <Checkbox
              checked={clearDownloadedList}
              onCheckedChange={(value): void => setClearDownloadedList(value === true)}
              data-testid="transfer-clear-checkbox"
            />
            Clear downloaded chapter list and reload from server
          </label>
          {/* [transfer-seed] lens L-01: say what the move does to "new". */}
          <p className="text-xs text-muted-foreground" data-testid="transfer-seed-note">
            Every chapter the new site lists right now counts as already
            known, so the move adds nothing to the Inbox and downloads
            nothing; only chapters the site adds later are new. Chapters
            you already downloaded stay marked as downloaded where the new
            site lists the same chapter link or title. Clearing the list
            only drops the old site&apos;s chapter links.
          </p>
          {transfer.isError ? <ErrorBanner error={transfer.error} /> : null}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={preview === null || !preview.valid || transfer.isPending}
            data-testid="transfer-apply"
            onClick={apply}
          >
            <ArrowRightLeft aria-hidden="true" />
            {transfer.isPending ? 'Transferring…' : 'Transfer'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
