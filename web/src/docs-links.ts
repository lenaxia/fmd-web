/**
 * Where the app's documentation links point. The server does not serve
 * the repository's docs/ tree (a relative `docs/USER-GUIDE.md` href
 * answers with the SPA index), so every docs link targets the rendered
 * file in the repository the image is built from.
 */
export const REPO_URL = 'https://github.com/lenaxia/fmd-web';
export const RELEASES_URL = `${REPO_URL}/releases`;
export const CHANGELOG_URL = `${REPO_URL}/blob/main/CHANGELOG.md`;
export const RUNBOOK_URL = `${REPO_URL}/blob/main/docs/runbook.md`;
export const USER_GUIDE_URL = `${REPO_URL}/blob/main/docs/USER-GUIDE.md`;

/** A docs/USER-GUIDE.md section link (`anchor` = the heading's GitHub slug). */
export function userGuideHref(anchor: string): string {
  return `${USER_GUIDE_URL}#${anchor}`;
}
