/**
 * Capability + known-broken badges (§5.10 / D3): the standing
 * ecosystem metric (§15) is rendered per module in Settings — every
 * flag the registry detected is visible, no silent breakage.
 *
 * Design-system retrofit: the vendored Badge on semantic variants
 * (destructive / secondary / default); titles and texts unchanged.
 */
import type { ReactElement } from 'react';
import type { ModuleSummaryT } from '../api/hooks';
import { Badge } from '@/components/ui/badge';

/** The known-broken badge's tooltip: what it means, then the raw flags. */
export function knownBrokenTitle(flags: readonly string[]): string {
  return `Known problem in this site's adapter, so it fails until an upstream fix lands (${flags.join(', ')})`;
}

export function CapabilityBadges(props: { module: ModuleSummaryT }): ReactElement {
  const caps = props.module.capabilities;
  return (
    <ul className="badge-list flex list-none flex-wrap items-center gap-1 p-0" aria-label={`Capability flags for ${props.module.name}`}>
      {/* Story 56 (plain words): ONE "not working" badge; the raw
       * registry flags (madara.run_html_load…) are the detail, in the
       * tooltip — never the label. */}
      {caps.known_broken_flags.length > 0 ? (
        <li>
          <Badge variant="destructive" className="badge-broken" title={knownBrokenTitle(caps.known_broken_flags)}>
            not working
          </Badge>
        </li>
      ) : null}
      {caps.requires_browser ? (
        <li>
          <Badge variant="secondary" className="badge-capability" title="Site requires the browser/antibot sidecar profile">needs browser</Badge>
        </li>
      ) : null}
      {caps.requires_subprocess ? (
        <li>
          <Badge variant="secondary" className="badge-capability" title="Site shells out to a subprocess (7z/python-gated helpers)">subprocess</Badge>
        </li>
      ) : null}
      {caps.bypass_python_gated ? (
        <li>
          <Badge variant="secondary" className="badge-capability" title="Site carries python-gated bypass code">bypass-gated</Badge>
        </li>
      ) : null}
      {caps.live_scrape_fallback ? (
        <li>
          <Badge
            variant="secondary"
            className="badge-capability"
            title="Directory capability: this site can list its titles directly from its own pages when no prebuilt list exists"
          >
            directory
          </Badge>
        </li>
      ) : null}
      {props.module.accountSupport ? (
        <li>
          <Badge variant="default" className="badge-account" title="Site supports account login">account</Badge>
        </li>
      ) : null}
    </ul>
  );
}
