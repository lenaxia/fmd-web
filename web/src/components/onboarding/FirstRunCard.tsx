/**
 * FirstRunCard ([salted-pintail-shines]): the onboarding ENTRY — a
 * card on the INBOX empty state (the natural "you just installed
 * this" surface; the empty state already renders when nothing has
 * arrived). Labeled "Choose your sites"; opens the three-step welcome
 * flow (?welcome=1&step=sites) or SKIPS — a skip is a decision that
 * sets the same one-way completion flag (the card is a hint, never a
 * gate; re-openable from Settings any time).
 */
import { Sparkles, X } from 'lucide-react';
import { toast } from 'sonner';
import { useCompleteOnboarding } from '../../api/hooks';
import { navigate } from '../../router';
import { Button } from '@/components/ui/button';

export function FirstRunCard(): React.ReactElement {
  const complete = useCompleteOnboarding();

  const onSkip = (): void => {
    complete.mutate(undefined, {
      onSuccess: (): void => {
        toast.message('Setup skipped — find it again under Settings any time.');
      },
      onError: (): void => {
        toast.error('Dismissing the setup card failed; try again in a moment.');
      },
    });
  };

  return (
    <section
      aria-label="First-run setup"
      data-testid="onboarding-card"
      className="mb-4 rounded-lg border border-primary/40 bg-surface px-4 py-5 max-sm:px-4"
    >
      <div className="flex items-start gap-3">
        <span className="mt-0.5 text-primary" aria-hidden="true">
          <Sparkles className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="text-base font-semibold" data-testid="onboarding-card-title">
            Choose your sites
          </h3>
          <p className="mt-1 text-sm text-muted-foreground">
            New here? Pick the sites you follow — their catalogs install, your searches prefer
            them, and new chapters land in this inbox. Takes about a minute.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className="max-md:min-h-touch-target"
              data-testid="onboarding-card-open"
              onClick={(): void => {
                navigate('inbox', { welcome: '1', step: 'sites' });
              }}
            >
              Choose your sites
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-md:min-h-touch-target"
              data-testid="onboarding-card-skip"
              disabled={complete.isPending}
              onClick={onSkip}
            >
              <X aria-hidden="true" />
              Skip — maybe later
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
