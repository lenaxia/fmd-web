/**
 * DeleteFavoriteDialog (favorites-parity): the FMD2 delete confirmation
 * for favorites — the visible Remove button and the row-menu Delete
 * both route here (FMD2 asks before removing a favorite).
 */
import type { ReactElement } from 'react';
import { Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useDeleteFavorite, type FavoriteT } from '../../api/hooks';

export function DeleteFavoriteDialog(props: {
  readonly favorite: FavoriteT | null;
  readonly onClose: () => void;
}): ReactElement {
  const { favorite, onClose } = props;
  const remove = useDeleteFavorite();

  return (
    <Dialog open={favorite !== null} onOpenChange={(next): void => { if (!next) onClose(); }}>
      <DialogContent className="delete-favorite-dialog sm:max-w-sm" data-testid="delete-favorite-dialog">
        <DialogHeader>
          <DialogTitle>Unfollow?</DialogTitle>
          <DialogDescription>
            {favorite === null
              ? ''
              : `${favorite.title ?? favorite.url}. The series leaves Favorites and is no longer checked; downloaded chapters and their ledger are kept.`}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={favorite === null || remove.isPending}
            data-testid="delete-favorite-confirm"
            onClick={(): void => {
              if (favorite === null) {
                return;
              }
              const name = favorite.title ?? favorite.url;
              remove.mutate(favorite.id, {
                onSuccess: (): void => {
                  // L-10: the removal is confirmed, not silent
                  toast.success(`Unfollowed ${name}. Downloaded chapters are kept.`);
                  onClose();
                },
              });
            }}
          >
            <Trash2 aria-hidden="true" />
            {remove.isPending ? 'Unfollowing…' : 'Unfollow'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
