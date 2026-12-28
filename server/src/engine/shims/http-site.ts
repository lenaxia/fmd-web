/**
 * Site identity for credential scoping: the registrable domain of a host
 * ("eTLD+1") and the same-site test the engine redirect loop and the
 * cover proxy share. No bundled Public Suffix List: the last two labels,
 * or three under a known multi-part second level (the families the
 * module corpus actually uses). IP literals and single-label hosts are
 * their own site — `1.2.3.4` and `5.6.3.4` are NOT the same site.
 *
 * Under-approximating the PSL errs toward "same site" only for unlisted
 * multi-part suffixes (e.g. `a.example.com.cn` vs `b.other.com.cn` both
 * collapse to `com.cn`); the list below is the seam to extend.
 */

const MULTIPART_SECOND_LEVEL: ReadonlySet<string> = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk',
  'com.au', 'net.au', 'org.au',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp',
  'com.br', 'com.mx', 'com.ar',
  'co.kr', 'co.nz', 'co.in', 'co.za',
  'com.sg', 'com.my', 'com.tr', 'com.ph', 'com.vn',
  'com.cn', 'com.hk', 'com.tw', 'co.id', 'co.th',
]);

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** Registrable domain of a hostname (lower-cased; IP literals verbatim). */
export function registrableDomain(host: string): string {
  const lower = host.toLowerCase().replace(/\.$/, '');
  if (lower.includes(':') || lower.startsWith('[') || IPV4.test(lower)) {
    return lower;
  }
  const labels = lower.split('.').filter((l): boolean => l !== '');
  if (labels.length <= 2) {
    return labels.join('.');
  }
  const second = `${labels[labels.length - 2]}.${labels[labels.length - 1]}`;
  if (MULTIPART_SECOND_LEVEL.has(second)) {
    return `${labels[labels.length - 3]}.${second}`;
  }
  return second;
}

/** Registrable domain of a URL's host; undefined when unparseable. */
export function siteOf(url: string): string | undefined {
  try {
    const host = new URL(url).hostname;
    return host === '' ? undefined : registrableDomain(host);
  } catch {
    return undefined;
  }
}

/**
 * Same site ⇔ both URLs parse and share a registrable domain. Anything
 * unparseable is treated as cross-site (fail closed for credentials).
 */
export function isSameSite(a: string, b: string): boolean {
  const siteA = siteOf(a);
  const siteB = siteOf(b);
  return siteA !== undefined && siteA === siteB;
}
