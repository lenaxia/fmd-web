/**
 * PageHeader (design system pattern): every page's title block —
 * consistent h-level, description and actions rhythm so all six tabs
 * read as one product. Patterns own the spacing scale; pages never
 * hand-roll margins.
 *
 * The title is the page's ONE <h1> (the header brand is not a
 * heading) and it names the browser tab: document.title follows it as
 * "<title> · FMD Web", or `documentTitle` when the h1 alone is too
 * generic (a site's Browse list names the site).
 */
import { useEffect, type ReactElement, type ReactNode } from 'react';
import { cn } from 'cn';

export const APP_NAME = 'FMD Web';

export function PageHeader(props: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
  /** Overrides the tab title's page part (default: `title`). */
  documentTitle?: string;
  /** Story 56: phones skip the helper line (the list owns the first screen). */
  descriptionDesktopOnly?: boolean;
}): ReactElement {
  const tabTitle = `${props.documentTitle ?? props.title} · ${APP_NAME}`;
  useEffect((): void => {
    document.title = tabTitle;
  }, [tabTitle]);
  return (
    <div className={cn('mb-6 flex flex-wrap items-start justify-between gap-4', props.className)}>
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">{props.title}</h1>
        {props.description !== undefined ? (
          <p
            className={cn(
              'mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]',
              props.descriptionDesktopOnly === true ? 'max-md:hidden' : '',
            )}
          >
            {props.description}
          </p>
        ) : null}
      </div>
      {props.actions !== undefined ? <div className="flex min-w-0 flex-wrap items-center gap-2">{props.actions}</div> : null}
    </div>
  );
}
