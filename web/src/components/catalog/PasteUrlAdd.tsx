/**
 * PasteUrlAdd ([crystal-nectar-pricks] D1 §2 ENTER — paste-URL, the
 * universal front door): paste any site page URL; the server resolves
 * the module by RootURL host (POST /api/info url-only — the M14 seam
 * whose typed 400s no_site_match / ambiguous_site already exist), the
 * preview card shows title / cover (via the proxy seam) / alt titles,
 * and the ONE decision is follow vs follow+auto-download — never a
 * wizard, never re-asked (the one-decision add). No mode switching,
 * no site picker for the common case; the command palette's
 * "Add manga by URL" action LANDS here (state/paste-url-arm) instead
 * of building a second form.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import { ClipboardPaste, Download, ExternalLink, Heart, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { useFavoriteState, useModules, useOpenByUrl, type InfoT } from '../../api/hooks';
import { ApiError } from '../../api/errors';
import { coverSrc } from '../../api/cover';
import {
  consumePasteUrlArm,
  consumePasteUrlFocusRequest,
  normalizePastedUrl,
  subscribePasteUrl,
  subscribePasteUrlFocus,
} from '../../state/paste-url-arm';
import { navigate, navigateToManga } from '../../router';
import { CoverImage } from '@/components/manga/CoverImage';
import { WebsiteBadge } from '@/components/catalog/WebsiteBadge';
import { ErrorBanner } from '@/components/patterns/ErrorBanner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { motionSafeScrollBehavior } from '@/state/use-media-query';
import { mangaStatusLabel } from '../../state/manga-status';

/** The typed failures that get HUMAN guidance (never a bare 500 page). */
interface ResolveError {
  readonly code: string;
  readonly message: string;
  /** [plain-errors] the API error itself (plain-words banner + Retry). */
  readonly api?: ApiError;
  /** [plain-errors] the URL whose resolve failed (Retry re-runs it). */
  readonly retryUrl?: string;
}

export function PasteUrlAdd(): ReactElement {
  const open = useOpenByUrl();
  const modules = useModules();
  const [url, setUrl] = useState('');
  const [preview, setPreview] = useState<InfoT | undefined>(undefined);
  const [error, setError] = useState<ResolveError | undefined>(undefined);
  const [outcome, setOutcome] = useState<'added' | 'added-auto' | 'exists' | undefined>(undefined);
  // The resolved preview is brought into view: on a phone it rendered
  // below the fold with focus left on <body> (story 28). Focus moves to
  // its title: the Preview button was disabled while resolving, which
  // dropped focus to <body>, so the next Tab restarted at the skip link
  // (WCAG 2.4.3, story 61). From the title, Tab reaches Follow.
  const previewRef = useRef<HTMLDivElement>(null);
  const previewTitleRef = useRef<HTMLHeadingElement>(null);
  useEffect((): void => {
    if (preview !== undefined) {
      previewRef.current?.scrollIntoView?.({ block: 'nearest', behavior: motionSafeScrollBehavior() });
      previewTitleRef.current?.focus({ preventScroll: true });
    }
  }, [preview]);

  // Membership + add for the RESOLVED manga ('' until the preview
  // exists — the hook disables its queries for the empty pair).
  const favorite = useFavoriteState(preview?.moduleId ?? '', preview?.url ?? '');
  const siteName: string | undefined = modules.data?.modules.find(
    (m): boolean => m.id === preview?.moduleId,
  )?.name;

  const resolve = async (raw: string): Promise<void> => {
    const target: string | undefined = normalizePastedUrl(raw);
    if (target === undefined) {
      setPreview(undefined);
      setOutcome(undefined);
      setError({
        code: 'not_a_url',
        message:
          "That doesn't look like a web address — paste the series page's full URL (e.g. https://…)",
      });
      return;
    }
    setError(undefined);
    setOutcome(undefined);
    try {
      const info = await open.mutateAsync({ url: target });
      setPreview(info);
    } catch (err: unknown) {
      setPreview(undefined);
      if (err instanceof ApiError) {
        setError({ code: err.code, message: err.message, api: err, retryUrl: target });
      } else if (err instanceof Error) {
        setError({ code: 'internal_error', message: err.message });
      } else {
        setError({ code: 'internal_error', message: 'resolving the URL failed' });
      }
      // The alert is announced; focus that the disabled Preview button
      // dropped goes back to the field, where the fix is typed.
      if (document.activeElement === null || document.activeElement === document.body) {
        document.getElementById('paste-url-input')?.focus();
      }
    }
  };

  // Palette arm channel: a pending arm (the palette navigated here
  // first) is consumed at mount; live arms (already on the home) fire
  // immediately. resolveRef keeps the effect wired to the latest
  // closure without re-subscribing per render.
  const resolveRef = useRef<(raw: string) => Promise<void>>((): Promise<void> => {
    return Promise.resolve();
  });
  useEffect((): void => {
    resolveRef.current = resolve;
  });
  useEffect((): (() => void) => {
    const onArm = (armed: string): void => {
      setUrl(armed);
      void resolveRef.current(armed);
    };
    const armed = consumePasteUrlArm();
    if (armed !== undefined) {
      onArm(armed);
    }
    return subscribePasteUrl(onArm);
  }, []);

  // Focus channel ([salted-pintail-shines]): the onboarding FINISH
  // lands here with the paste box focused — pending requests are
  // consumed at mount (navigate-then-focus), live ones fire now. The
  // input carries a stable DOM id, so focus targets it directly (the
  // shared Input does not forward refs).
  useEffect((): (() => void) => {
    const focus = (): void => {
      document.getElementById('paste-url-input')?.focus();
    };
    if (consumePasteUrlFocusRequest()) {
      focus();
    }
    return subscribePasteUrlFocus(focus);
  }, []);

  const follow = async (autoDownload: boolean): Promise<void> => {
    if (preview === undefined) {
      return;
    }
    try {
      await favorite.add({
        title: preview.title,
        ...(autoDownload ? { autoDownload: true } : {}),
      });
      setOutcome(autoDownload ? 'added-auto' : 'added');
      toast.success(`Following ${preview.title} — it is on Favorites now.`);
    } catch (err: unknown) {
      if (err instanceof ApiError && err.code === 'conflict') {
        setOutcome('exists');
        toast.message(`You already follow ${preview.title}.`);
      } else if (err instanceof ApiError) {
        setError({ code: err.code, message: err.message });
      } else {
        setError({ code: 'internal_error', message: 'following failed' });
      }
    }
  };

  const resolved: boolean = outcome !== undefined || favorite.isFavorited;
  const resolving: boolean = open.isPending;

  const onPasteClick = async (): Promise<void> => {
    try {
      const text: string = await globalThis.navigator.clipboard.readText();
      if (normalizePastedUrl(text) !== undefined) {
        setUrl(text.trim());
        void resolve(text);
      } else {
        setError({
          code: 'not_a_url',
          message: 'The clipboard holds no URL — paste into the box and press Preview.',
        });
      }
    } catch {
      setError({
        code: 'not_a_url',
        message: 'Clipboard read failed — paste into the box and press Preview.',
      });
    }
  };

  return (
    <section aria-label="Add manga by URL" className="mx-auto mb-6 max-w-2xl" data-testid="paste-url-add">
      <form
        className="flex flex-wrap items-center gap-2"
        // noValidate: native type=url validation would swallow the
        // submit for scheme-less pastes ('site.example/x') with a
        // browser bubble instead of OUR guidance — normalizePastedUrl
        // owns the verdict here.
        noValidate
        onSubmit={(event: FormEvent<HTMLFormElement>): void => {
          event.preventDefault();
          void resolve(url);
        }}
      >
        {/* Below md the label and the field each take a full row (story
         * 28: beside the label and both buttons the field was 95 px wide
         * at 390 — too narrow to see a pasted URL). */}
        <label htmlFor="paste-url-input" className="text-sm font-medium max-md:w-full">
          Add by URL
        </label>
        <Input
          id="paste-url-input"
          name="url"
          type="url"
          className="min-w-0 flex-1 max-md:basis-full"
          placeholder="Paste any manga series URL — the site is detected automatically"
          value={url}
          onChange={(e): void => {
            setUrl(e.target.value);
          }}
        />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={resolving}
          onClick={(): void => {
            void onPasteClick();
          }}
        >
          <ClipboardPaste aria-hidden="true" />
          Paste
        </Button>
        <Button type="submit" size="sm" disabled={resolving}>
          {resolving ? <Loader2 aria-hidden="true" className="animate-spin" /> : null}
          {resolving ? 'Resolving…' : 'Preview'}
        </Button>
      </form>

      {error !== undefined && error.api !== undefined && error.code !== 'no_site_match' && error.code !== 'ambiguous_site' ? (
        // [plain-errors] (lens L-08) the real cause in plain words, the
        // real status if any, and a Retry
        <div className="mt-3" data-testid="paste-url-error" data-error-code={error.code}>
          <ErrorBanner
            error={error.api}
            retrying={resolving}
            {...(error.retryUrl !== undefined
              ? { onRetry: (): void => { void resolve(error.retryUrl ?? ''); } }
              : {})}
          />
        </div>
      ) : error !== undefined ? (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm"
          data-testid="paste-url-error"
          data-error-code={error.code}
        >
          {error.code === 'no_site_match' ? (
            <>
              <p className="font-medium">No site matches this URL.</p>
              <p className="mt-1 text-muted-foreground">
                It must be a series page on a supported site — check what's
                supported, then paste the page URL from there.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-2"
                onClick={(): void => {
                  navigate('browse', { sites: '1' });
                }}
              >
                Browse supported sites
              </Button>
            </>
          ) : error.code === 'ambiguous_site' ? (
            <>
              <p className="font-medium">This host is shared by more than one site.</p>
              <p className="mt-1 text-muted-foreground">
                Candidates: {error.message}. Open the site you meant and paste its page URL, or
                search for the title instead.
              </p>
            </>
          ) : (
            <p>{error.message}</p>
          )}
        </div>
      ) : null}

      {resolving ? (
        <p role="status" aria-live="polite" className="mt-3 text-sm text-muted-foreground">
          Resolving the URL and fetching title info…
        </p>
      ) : null}

      {preview !== undefined ? (
        <div ref={previewRef} className="mt-3">
        <Card data-testid="paste-url-preview">
          <CardContent className="flex max-md:flex-col flex-row gap-4 pt-6">
            <CoverImage
              src={coverSrc(preview.moduleId, preview.coverLink) ?? ''}
              alt={`${preview.title} cover`}
              testId="paste-url-cover"
              className="size-24"
            />
            <div className="min-w-0 flex-1">
              <h3
                ref={previewTitleRef}
                tabIndex={-1}
                className="truncate text-base font-semibold outline-none"
                data-testid="paste-url-title"
              >
                {preview.title}
              </h3>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                {siteName !== undefined ? <WebsiteBadge siteName={siteName} siteId={preview.moduleId} /> : null}
                <span className="text-xs text-muted-foreground">
                  {String(preview.numChapter)} chapter{preview.numChapter === 1 ? '' : 's'}
                  {preview.status !== '' ? ` · ${mangaStatusLabel(preview.status)}` : ''}
                </span>
              </div>
              {preview.altTitles !== '' ? (
                <p className="mt-1 text-sm text-muted-foreground" data-testid="paste-url-alt-titles">
                  {preview.altTitles}
                </p>
              ) : null}
              {preview.authors !== '' ? (
                <p className="mt-1 text-sm text-muted-foreground">by {preview.authors}</p>
              ) : null}

              {resolved ? (
                <div className="mt-3 flex flex-wrap items-center gap-2" data-testid="paste-url-done">
                  <p role="status" className="text-sm font-medium text-success">
                    {outcome === 'added-auto'
                      ? 'Followed — new chapters will download automatically.'
                      : outcome === 'added'
                        ? 'Followed.'
                        : 'Already following.'}
                  </p>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={(): void => {
                      navigate('favorites', {});
                    }}
                  >
                    <Heart aria-hidden="true" />
                    Open Favorites
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={(): void => {
                      navigateToManga({
                        module: preview.moduleId,
                        url: preview.url,
                        title: preview.title,
                      });
                    }}
                  >
                    <ExternalLink aria-hidden="true" />
                    Open manga page
                  </Button>
                </div>
              ) : (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={favorite.isMutating}
                    data-testid="paste-url-follow"
                    onClick={(): void => {
                      void follow(false);
                    }}
                  >
                    <Heart aria-hidden="true" />
                    {favorite.isMutating ? 'Following…' : 'Follow'}
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={favorite.isMutating}
                    data-testid="paste-url-follow-auto"
                    onClick={(): void => {
                      void follow(true);
                    }}
                  >
                    <Download aria-hidden="true" />
                    Follow + auto-download
                  </Button>
                  {/* Look before following (story 28): the manga page —
                   * chapters, one-off downloads — without a commitment. */}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="paste-url-open"
                    onClick={(): void => {
                      navigateToManga({
                        module: preview.moduleId,
                        url: preview.url,
                        title: preview.title,
                      });
                    }}
                  >
                    <ExternalLink aria-hidden="true" />
                    Open manga page
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    Following checks for new chapters automatically
                  </span>
                </div>
              )}
            </div>
          </CardContent>
        </Card>
        </div>
      ) : null}
    </section>
  );
}
