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
 * The curated starter set — the SAME opinionated, verified-live ids the
 * server's D20 bootstrap installs (server/src/runtime/
 * catalog-defaults.ts DEFAULT_BOOTSTRAP_CATALOGS): small, popular, and
 * known to have FMD2-DB catalogs. Mirrored web-side because the
 * registry join is client-side; derivation stays honest by rendering
 * ONLY ids the live module registry actually carries (a retired site
 * drops out of the list instead of rendering a dead row) and by
 * dimming any starter row whose availability record says unreachable.
 */
export const ONBOARDING_STARTER_SITE_IDS: readonly string[] = [
  // KLManga
  '010777f53bf2414fad039b9567c8a9ce',
  // InManga
  '03ae42ac9141443fa0711bd401c0203d',
  // MangaPark (mangapark.me variant)
  '09d49c7760904bc2817dbc80757de44a',
  // Hentai2Read
  '053da85062184626a0a1ff6d57c3c955',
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
