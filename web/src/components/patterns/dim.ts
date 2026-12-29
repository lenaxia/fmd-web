/**
 * The ONE "dimmed" treatment for rows the UI de-emphasizes: known-broken
 * or last-check-failed sites, de-prioritized search hits, dead-site
 * Attention rows, unreachable preferred chips, excluded filter chips.
 *
 * Dimming is a COLOR, not opacity. `opacity-60` multiplied every color
 * in the row against the background, so dimmed text fell below WCAG AA
 * (site meta 3.38:1 dark / 2.26:1 light; a known-broken badge 2.21:1).
 * The muted text token is ≥ 4.5:1 on every surface in both themes
 * (pinned by web/test/token-contrast.test.ts, which also composites this
 * class), and it stays visibly quieter than --foreground. Badges and
 * chips inside a dimmed row keep their own full-contrast colors.
 */
export const DIMMED = 'text-muted-foreground';
