/**
 * Onboarding pure helpers ([salted-pintail-shines]): the rendered
 * EXAMPLE filename for the files-peek step + the curated starter-set
 * derivation. No React, no network — the unit tests pin these shapes.
 */

/**
 * Render the example chapter filename the files-peek step shows — the
 * frozen convention made VISIBLE before anything downloads
 * (server/src/jobs/library/filenames.ts is the authority; this mirror
 * only renders, it never names real files).
 *
 * The example chapter is position 4 of a series' chapter list with the
 * name `Ch.002.2` (a fractional chapter number — the case that shows
 * the numbering-vs-chapter split best). Substitution is the same
 * literal placeholder replacement the server performs
 * (filenames.ts substitute): unknown placeholders stay literal.
 */
export function exampleChapterFileName(template: string, format: string): string {
  return `${template
    .split('%NUMBERING%')
    .join('0004')
    .split('%CHAPTER%')
    .join('Ch.002.2')
    .trim()}.${format}`;
}

/**
 * The curated starter set — the SAME opinionated ids the
 * server's D20 bootstrap installs (server/src/runtime/
 * catalog-defaults.ts DEFAULT_BOOTSTRAP_CATALOGS): small, popular, and
 * known to have FMD2-DB catalogs. Mirrored web-side because the
 * registry join is client-side; derivation stays honest by rendering
 * ONLY ids the live module registry actually carries (a retired site
 * drops out of the list instead of rendering a dead row) and by
 * dimming any starter row whose availability record says unreachable.
 * SFW by default (story 29): no adult catalog is a starter; adult
 * catalogs stay installable from the Settings → Sites registry. What
 * is verified about the set (module registration, FMD2-DB HEAD, a live
 * search + GetInfo — NOT downloads) is spelled out in catalog-defaults.ts.
 */
export const ONBOARDING_STARTER_SITE_IDS: readonly string[] = [
  // MangaKatana
  '29826228ef9e4d1bad17f4c22e8d9951',
  // MangaKakalot
  '74674292e13c496699b8c5e4efd4b583',
  // MangaNato
  'fa8bb4d1ceea4c8fa0e98c00755f95d4',
];

/** The starter rows in curated order, registry-joined (missing ids drop). */
export function starterSetSites<T extends { readonly id: string }>(
  modules: readonly T[],
): readonly T[] {
  const byId = new Map<string, T>();
  for (const module of modules) {
    byId.set(module.id, module);
  }
  return ONBOARDING_STARTER_SITE_IDS.flatMap((id): readonly T[] => {
    const found = byId.get(id);
    return found === undefined ? [] : [found];
  });
}
