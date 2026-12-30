/**
 * ErrorBanner (design system pattern): renders an API error as
 * user-visible feedback with an alert role, on token styling
 * (destructive surface).
 *
 * [plain-errors] (lens L-08) The banner reads in plain words
 * (api/error-copy.ts): what failed, what to do, the REAL HTTP status
 * only when the site answered, and the server's own text as the
 * evidence line — never the raw envelope code (`upstream_error`) or a
 * synthetic "HTTP 500". `onRetry` adds a Retry button for failures that
 * trying again can fix.
 */
import type { ReactElement } from 'react';
import { CircleAlert, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { plainError } from '@/api/error-copy';

export function ErrorBanner(props: {
  error: unknown;
  /** Retry the failed action (shown when the cause is transient). */
  onRetry?: () => void;
  /** Disable Retry while the retried action runs. */
  retrying?: boolean;
}): ReactElement {
  const plain = plainError(props.error);
  const showDetail = plain.detail !== undefined && plain.detail !== plain.title;
  return (
    <div
      role="alert"
      aria-live="assertive"
      className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm"
    >
      <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="min-w-0 flex-1">
        <p>
          <strong className="font-semibold text-destructive" data-testid="error-banner-title">
            {plain.title}
          </strong>
          {plain.httpStatus !== undefined ? (
            <span className="ml-1 text-muted-foreground" data-testid="error-banner-status">
              (HTTP {plain.httpStatus})
            </span>
          ) : null}
        </p>
        {plain.hint !== undefined ? <p data-testid="error-banner-hint">{plain.hint}</p> : null}
        {showDetail ? (
          <p className="break-words text-xs text-muted-foreground" data-testid="error-banner-detail">
            {plain.detail}
          </p>
        ) : null}
      </div>
      {props.onRetry !== undefined && plain.retryable ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="shrink-0"
          disabled={props.retrying === true}
          onClick={props.onRetry}
          data-testid="error-banner-retry"
        >
          <RotateCw aria-hidden="true" />
          {props.retrying === true ? 'Retrying…' : 'Retry'}
        </Button>
      ) : null}
    </div>
  );
}
