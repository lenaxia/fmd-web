/**
 * MobileDisclosure (design system pattern, story 56): secondary controls
 * that sit ABOVE a list collapse behind one 44px toggle on phones, so
 * the list itself (the content the user came for) starts in the first
 * screen. At >= md (or with `enabled={false}`) the children render
 * inline, unchanged — desktop has the room. Unlike FilterBar (a Sheet),
 * the expanded controls stay in the page flow, right under the toggle.
 *
 * The children are ALWAYS mounted, in the same tree position (collapsed
 * = the `hidden` attribute): flipping between the inline and the
 * collapsed chrome never remounts them, so their local state (an open
 * picker, a typed draft) survives a viewport or mode change.
 *
 * jsdom/unit tests take the desktop branch by default (useMediaQuery
 * answers false until matchMedia says otherwise); touch suites flip it
 * with stubTouchMedia.
 */
import { useId, useState, type ReactElement, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { useMediaQuery } from '@/state/use-media-query';

export const MOBILE_QUERY = '(max-width: 767px)';

export function MobileDisclosure(props: {
  /** The toggle's text ("Search and filters"). */
  readonly label: string;
  /** Optional short state next to the label ("2 on"). */
  readonly summary?: string | undefined;
  readonly testId: string;
  /** false = always inline (the surface does not need the room now). */
  readonly enabled?: boolean;
  /** Collapsed chrome only: a status shown beside the toggle (one row). */
  readonly aside?: ReactNode;
  readonly children: ReactNode;
}): ReactElement {
  const isMobile = useMediaQuery(MOBILE_QUERY);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const collapsible: boolean = isMobile && props.enabled !== false;
  return (
    <div
      className={collapsible ? 'my-3' : undefined}
      data-testid={props.testId}
      data-collapsible={collapsible ? 'true' : 'false'}
      data-open={!collapsible || open ? 'true' : 'false'}
    >
      {collapsible ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-touch-target"
            aria-expanded={open}
            aria-controls={panelId}
            data-testid={`${props.testId}-toggle`}
            onClick={(): void => {
              setOpen((prev): boolean => !prev);
            }}
          >
            {props.label}
            {props.summary !== undefined && props.summary !== '' ? (
              <span className="text-muted-foreground">· {props.summary}</span>
            ) : null}
            <ChevronDown aria-hidden="true" className={cn('transition-transform', open ? 'rotate-180' : '')} />
          </Button>
          {props.aside}
        </div>
      ) : null}
      <div id={panelId} className={collapsible ? 'mt-3' : undefined} hidden={collapsible && !open}>
        {props.children}
      </div>
    </div>
  );
}
