/**
 * Token-level contrast gate (story 28 round 2, WCAG 1.4.3): every
 * text/background token pair the UI renders, computed from
 * web/src/styles/tokens.css in BOTH themes, must reach 4.5:1. Three
 * parts:
 *
 *  1. plain pairs: text tokens on the surfaces they sit on, the
 *     `*-foreground` on its fill, and the hover fills (`/90`);
 *  2. tinted pairs: accent text on its own `/5`–`/15` tint, composited
 *     over the surface below (Tailwind's `/NN` is alpha, painted over the
 *     backdrop); the manga page's file-state badges are also measured
 *     and EVERY translucent fill in web/src is swept with its text, tint
 *     on tint inside tinted rows (tintFailures);
 *  3. the DIM state: the shared DIMMED class (patterns/dim.ts) and every
 *     opacity-dimmed text container in web/src. Opacity multiplies EVERY
 *     color in the subtree against the backdrop, so each pair above is
 *     re-checked composited at that opacity. This is what the axe gate
 *     missed with a sanitized fixture: known-broken Settings rows
 *     (`opacity-60`) measured 2.21:1–3.38:1 on real data.
 *
 * Colors are converted from oklch to sRGB with the CSS Color 4
 * matrices, then composited in sRGB, the way the browser paints.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DIMMED } from '../src/components/patterns/dim';

const webRoot: string = fileURLToPath(new URL('..', import.meta.url));
const css: string = readFileSync(join(webRoot, 'src', 'styles', 'tokens.css'), 'utf8');

type Rgb = readonly [number, number, number];
type Theme = 'dark' | 'light';

function block(selector: RegExp): string {
  const match = selector.exec(css);
  if (match === null) {
    throw new Error(`tokens.css: no block for ${String(selector)}`);
  }
  return match[1] ?? '';
}

function tokens(body: string): Map<string, Rgb> {
  const out = new Map<string, Rgb>();
  for (const m of body.matchAll(/--([a-z-]+):\s*oklch\(([\d.]+)\s+([\d.]+)\s+([\d.]+)\)/g)) {
    out.set(m[1] ?? '', oklchToLinearSrgb(Number(m[2]), Number(m[3]), Number(m[4])));
  }
  return out;
}

/** oklch → LINEAR sRGB, gamut-clipped (CSS Color 4 OKLab matrices). */
function oklchToLinearSrgb(l: number, c: number, h: number): Rgb {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l1 = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m1 = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s1 = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clip = (v: number): number => Math.min(1, Math.max(0, v));
  return [
    clip(4.0767416621 * l1 - 3.3077115913 * m1 + 0.2309699292 * s1),
    clip(-1.2684380046 * l1 + 2.6097574011 * m1 - 0.3413193965 * s1),
    clip(-0.0041960863 * l1 - 0.7034186147 * m1 + 1.707614701 * s1),
  ];
}

const encode = (v: number): number => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
const decode = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);

/** `top` at `alpha` painted over `under`, blended in gamma-encoded sRGB like the browser. */
function over(top: Rgb, alpha: number, under: Rgb): Rgb {
  return [0, 1, 2].map((i): number => decode(encode(top[i] ?? 0) * alpha + encode(under[i] ?? 0) * (1 - alpha))) as unknown as Rgb;
}

function luminance(rgb: Rgb): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function ratio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y): number => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

const THEMES: Record<Theme, Map<string, Rgb>> = {
  dark: tokens(block(/:root,\s*\.dark\s*\{([^}]*)\}/)),
  light: tokens(block(/\n\.light\s*\{([^}]*)\}/)),
};

/** The surfaces text sits on (page, panels, menus, chips, hover rows). */
const SURFACES = ['background', 'surface', 'card', 'popover', 'muted', 'secondary', 'accent', 'surface-hover'] as const;

/** A text token on a fill; the fill is `alpha` of `bg` over `under` (alpha 1 = solid). */
interface Pair {
  readonly fg: string;
  readonly bg: string;
  readonly alpha?: number;
  readonly under?: string;
  /** Text alpha (`text-X/NN`), painted over the fill. */
  readonly fgAlpha?: number;
  /** A tint between `under` and the `bg` tint (a badge on a tinted row). */
  readonly row?: Tint;
}

function pairs(): Pair[] {
  const out: Pair[] = [];
  for (const s of SURFACES) {
    out.push({ fg: 'foreground', bg: s }, { fg: 'muted-foreground', bg: s });
  }
  for (const s of ['background', 'surface', 'card', 'popover']) {
    out.push({ fg: 'primary', bg: s }, { fg: 'destructive', bg: s }, { fg: 'success', bg: s });
  }
  for (const fill of ['primary', 'secondary', 'accent', 'destructive', 'card', 'popover']) {
    out.push({ fg: `${fill}-foreground`, bg: fill });
  }
  for (const state of ['queued', 'running', 'retry', 'done', 'failed', 'cancelled']) {
    out.push({ fg: `state-${state}-foreground`, bg: `state-${state}` });
  }
  // The inactive tab's alpha text (ui/tabs.tsx `text-foreground/60`, light; dark uses muted-foreground).
  out.push({ fg: 'foreground', fgAlpha: 0.6, bg: 'muted' }, { fg: 'foreground', fgAlpha: 0.6, bg: 'background' });
  // Hover fills (`hover:bg-primary/90`, `hover:bg-destructive/90`).
  for (const fill of ['primary', 'destructive']) {
    for (const under of ['background', 'card']) {
      out.push({ fg: `${fill}-foreground`, bg: fill, alpha: 0.9, under });
    }
  }
  // Accent text on its own tint (badges, chips, the downloaded pill).
  for (const [fg, alphas] of [
    ['primary', [0.05, 0.1, 0.15]],
    ['destructive', [0.05, 0.1, 0.15]],
    ['success', [0.05, 0.1]],
  ] as const) {
    for (const alpha of alphas) {
      for (const under of ['background', 'card']) {
        out.push({ fg, bg: fg, alpha, under });
      }
    }
  }
  return out;
}

interface Tint {
  readonly token: string;
  readonly alpha: number;
}

/** Tailwind's palette (`amber-600`…), for the few palette colors web/src paints. */
const PALETTE: Map<string, Rgb> = ((): Map<string, Rgb> => {
  const theme = readFileSync(join(webRoot, '..', 'node_modules', 'tailwindcss', 'theme.css'), 'utf8');
  const out = new Map<string, Rgb>([
    ['black', [0, 0, 0]],
    ['white', [1, 1, 1]],
  ]);
  for (const m of theme.matchAll(/--color-([a-z]+-\d+):\s*oklch\(([\d.]+)%\s+([\d.]+)\s+([\d.]+)\)/g)) {
    out.set(m[1] ?? '', oklchToLinearSrgb(Number(m[2]) / 100, Number(m[3]), Number(m[4])));
  }
  return out;
})();

/**
 * Tint sweep (v0.7.0 audit GAP 1 + PR #46 review): EVERY translucent fill
 * (`bg-X/NN`, any variant prefix) in a web/src .tsx string literal,
 * vendored ui/ included, measured with the text it carries in both themes
 * on every surface it can sit on, hover fill included. A fill's text is
 * the `text-X` colors of the same literal (`dark:text-X` for dark); a
 * fill whose literal names no text color carries whatever its children
 * use, so every accent/body text token is checked on it. Tint on tint:
 * fills inside a TINTED ROW (TINTED_ROWS) are also measured on the row's
 * tint. A row's hover fill (`hover:bg-surface-hover`) replaces its tint,
 * so the hovered case is the plain surface-hover backdrop.
 *
 * The audit's case: the manga page's "missing" chapter badge,
 * `bg-destructive/15` on the downloaded row's `bg-primary/5`, 4.27:1
 * (light). The review's: the Files section orphan badge,
 * `bg-amber-500/15 text-amber-600`, 2.75:1 (light).
 */
const PLAIN_BACKDROPS = ['background', 'card', 'popover'] as const;
const INHERITED_TEXT = ['foreground', 'muted-foreground', 'primary', 'destructive', 'success'] as const;

/**
 * Files whose fills render inside list rows: measured on the row's hover
 * fill too, and (tint on tint) on the row's own tints.
 */
const TINTED_ROWS: readonly { readonly file: string; readonly tints: readonly string[] }[] = [
  { file: 'pages/MangaPage.tsx', tints: ['primary/5'] }, // the downloaded chapter row
  { file: 'components/catalog/CatalogEntryRow.tsx', tints: ['primary/5', 'success/5'] }, // new / completed entries
  { file: 'components/library/FileStateBadge.tsx', tints: [] }, // Library and Files section rows (untinted)
];

/** Fills that never carry text (scrims, tracks, handles): exempt, pinned so a stale entry fails. */
const TEXTLESS_FILLS: readonly { readonly file: string; readonly fill: string; readonly why: string }[] = [
  { file: 'components/favorites/NewChaptersSheet.tsx', fill: 'muted-foreground/40', why: 'aria-hidden drag handle' },
  { file: 'components/ui/sheet.tsx', fill: 'black/50', why: 'overlay scrim' },
  { file: 'components/ui/dialog.tsx', fill: 'black/50', why: 'overlay scrim' },
  { file: 'components/ui/progress.tsx', fill: 'primary/20', why: 'progress track' },
];

/** Fills painted on a solid fill rather than a surface, with the text they carry there. */
const FILL_CONTEXTS: readonly { readonly file: string; readonly fill: string; readonly on: string; readonly text: readonly string[] }[] = [
  // the step number chip inside the active (solid primary) onboarding step
  { file: 'components/onboarding/OnboardingFlow.tsx', fill: 'primary-foreground/20', on: 'primary', text: ['primary-foreground'] },
];

interface TintUse {
  readonly file: string;
  readonly line: number;
  readonly fill: Tint;
  /** Only the dark theme paints it (`dark:` variant). */
  readonly darkOnly: boolean;
  readonly text: Record<Theme, readonly { token: string; alpha: number }[]>;
}

function colorKnown(name: string): boolean {
  return THEMES.dark.has(name) || PALETTE.has(name);
}

function variantsOf(prefix: string): { dark: boolean; state: string[] } {
  const parts = prefix.split(':').filter((v): boolean => v !== '');
  return { dark: parts.includes('dark'), state: parts.filter((v): boolean => v !== 'dark') };
}

function tintUses(): TintUse[] {
  const out: TintUse[] = [];
  for (const source of styledSources()) {
    if (!source.file.endsWith('.tsx')) {
      continue;
    }
    source.text.split('\n').forEach((text, index): void => {
      if (/^\s*(\*|\/\/|\/\*)/.test(text)) {
        return;
      }
      for (const lit of text.matchAll(/'([^']*)'|"([^"]*)"|`([^`]*)`/g)) {
        const str = lit[1] ?? lit[2] ?? lit[3] ?? '';
        const textClasses = [...str.matchAll(/(?<=^|\s)((?:[^\s:]+:)*)text-(?:\(--)?([a-z]+(?:-[a-z]+)*?(?:-\d+)?)\)?(?:\/(\d+))?(?=\s|$|!)/g)]
          .filter((t): boolean => colorKnown(t[2] ?? ''))
          .map((t) => ({ variants: variantsOf(t[1] ?? ''), color: { token: t[2] ?? '', alpha: t[3] !== undefined ? Number(t[3]) / 100 : 1 } }));
        for (const m of str.matchAll(/(?<=^|\s)((?:[^\s:]+:)*)bg-([a-z]+(?:-[a-z]+)*?(?:-\d+)?)\/(\d+)(?=\s|$|!)/g)) {
          const token = m[2] ?? '';
          if (!colorKnown(token)) {
            throw new Error(`${source.file}:${String(index + 1)}: bg-${token}/${m[3] ?? ''} is not a token or palette color`);
          }
          // A text class applies to this fill when its state variants
          // (hover:, data-[…]:, selection: …) are all on the fill too:
          // `data-[state=checked]:text-X` never paints on the unchecked fill.
          const fillVariants = variantsOf(m[1] ?? '');
          const texts: Record<Theme, { token: string; alpha: number }[]> = { dark: [], light: [] };
          for (const t of textClasses) {
            if (t.variants.state.every((v): boolean => fillVariants.state.includes(v))) {
              (t.variants.dark ? texts.dark : texts.light).push(t.color);
            }
          }
          out.push({
            file: source.file,
            line: index + 1,
            fill: { token, alpha: Number(m[3]) / 100 },
            darkOnly: fillVariants.dark,
            text: { light: texts.light, dark: texts.dark.length > 0 ? texts.dark : texts.light },
          });
        }
      }
    });
  }
  return out;
}

const fillName = (t: Tint): string => `${t.token}/${String(Math.round(t.alpha * 100))}`;

function tintFailures(theme: Theme): string[] {
  const failing: string[] = [];
  const rowFill = (u: TintUse): boolean =>
    TINTED_ROWS.some((r): boolean => r.file === u.file && r.tints.includes(fillName(u.fill)));
  for (const use of tintUses()) {
    if (use.darkOnly && theme === 'light') {
      continue;
    }
    if (TEXTLESS_FILLS.some((x): boolean => x.file === use.file && x.fill === fillName(use.fill))) {
      continue;
    }
    const context = FILL_CONTEXTS.find((x): boolean => x.file === use.file && x.fill === fillName(use.fill));
    const row = TINTED_ROWS.find((r): boolean => r.file === use.file);
    const rows: (Tint | undefined)[] = [undefined];
    const backdrops: string[] =
      context !== undefined ? [context.on] : row !== undefined ? [...PLAIN_BACKDROPS, 'surface-hover'] : [...PLAIN_BACKDROPS];
    if (row !== undefined && !rowFill(use)) {
      for (const t of row.tints) {
        const [token = '', alpha = '0'] = t.split('/');
        rows.push({ token, alpha: Number(alpha) / 100 });
      }
    }
    const inherited = context !== undefined ? context.text : INHERITED_TEXT;
    const texts = use.text[theme].length > 0 ? use.text[theme] : inherited.map((token) => ({ token, alpha: 1 }));
    for (const fg of texts) {
      for (const under of backdrops) {
        for (const r of rows) {
          // a row sits on the page or a card; hovered, its fill is surface-hover (no tint)
          if (r !== undefined && under !== 'background' && under !== 'card') {
            continue;
          }
          const pair: Pair = { fg: fg.token, fgAlpha: fg.alpha, bg: use.fill.token, alpha: use.fill.alpha, under, ...(r !== undefined ? { row: r } : {}) };
          const value = measure(theme, pair);
          if (value < AA) {
            failing.push(`${use.file}:${String(use.line)} ${label(pair)} = ${value.toFixed(2)}`);
          }
        }
      }
    }
  }
  return failing;
}

function measure(theme: Theme, pair: Pair, dimAlpha = 1, dimUnder = 'background'): number {
  const t = THEMES[theme];
  const get = (name: string): Rgb => {
    const value = t.get(name) ?? PALETTE.get(name);
    if (value === undefined) {
      throw new Error(`${theme}: token --${name} missing`);
    }
    return value;
  };
  const backdrop = get(dimUnder);
  let bg = get(pair.bg);
  if (pair.alpha !== undefined) {
    let under = get(pair.under ?? 'background');
    if (pair.row !== undefined) {
      under = over(get(pair.row.token), pair.row.alpha, under);
    }
    bg = over(bg, pair.alpha, under);
  }
  // An opacity-dimmed subtree is painted opaque, then composited onto the
  // backdrop at dimAlpha: text and fill each blend with the backdrop.
  const text = pair.fgAlpha !== undefined && pair.fgAlpha < 1 ? over(get(pair.fg), pair.fgAlpha, bg) : get(pair.fg);
  const fg = over(text, dimAlpha, backdrop);
  const fill = over(bg, dimAlpha, backdrop);
  return ratio(fg, fill);
}

function label(p: Pair): string {
  const row = p.row !== undefined ? ` over ${p.row.token}/${String(Math.round(p.row.alpha * 100))}` : '';
  const fgAlpha = p.fgAlpha !== undefined && p.fgAlpha < 1 ? `/${String(Math.round(p.fgAlpha * 100))}` : '';
  return `${p.fg}${fgAlpha} on ${p.bg}${p.alpha !== undefined ? `/${String(Math.round(p.alpha * 100))}${row} over ${p.under ?? 'background'}` : ''}`;
}

const AA = 4.5;

describe('token contrast (WCAG AA 4.5:1) — every text/background pair, both themes', (): void => {
  for (const theme of ['dark', 'light'] as const) {
    it(`${theme}: plain, hover and tinted pairs`, (): void => {
      const failing = pairs()
        .map((p): string => `${label(p)} = ${measure(theme, p).toFixed(2)}`)
        .filter((line): boolean => Number(line.split(' = ')[1]) < AA);
      expect(failing).toEqual([]);
    });

    it(`${theme}: every tinted fill in web/src with its text, on plain, tinted-row and hovered backdrops`, (): void => {
      expect(tintFailures(theme)).toEqual([]);
    });
  }

  it('the tint sweep sees the badges it exists for, and its row / exemption lists are not stale', (): void => {
    const uses = tintUses();
    const has = (file: string, fill: string): boolean => uses.some((u): boolean => u.file === file && fillName(u.fill) === fill);
    expect(uses.filter((u): boolean => u.file === 'components/library/FileStateBadge.tsx').length).toBe(3);
    expect(uses.filter((u): boolean => u.file === 'pages/MangaPage.tsx').length).toBe(3);
    // the orphan badge's light and dark text are both read
    const orphan = uses.find((u): boolean => u.file === 'components/library/FileStateBadge.tsx' && u.fill.token.startsWith('amber-'));
    expect(orphan?.text.light.length).toBe(1);
    expect(orphan?.text.dark.length).toBe(1);
    expect(orphan?.text.light[0]?.token).not.toBe(orphan?.text.dark[0]?.token);
    for (const row of TINTED_ROWS) {
      for (const tint of row.tints) {
        expect(has(row.file, tint), `${row.file}: row tint ${tint}`).toBe(true);
      }
    }
    for (const x of TEXTLESS_FILLS) {
      expect(has(x.file, x.fill), `${x.file}: ${x.fill} (${x.why})`).toBe(true);
    }
    for (const x of FILL_CONTEXTS) {
      expect(has(x.file, x.fill), `${x.file}: ${x.fill} on ${x.on}`).toBe(true);
    }
  });

  it('the stacked measurement reproduces the audit: light destructive/15 over primary/5 over background = 4.27:1', (): void => {
    const pair: Pair = { fg: 'destructive', bg: 'destructive', alpha: 0.15, under: 'background', row: { token: 'primary', alpha: 0.05 } };
    expect(measure('light', pair)).toBeCloseTo(4.27, 2);
  });

  it('the sweep reproduces the review: light amber-600 on amber-500/15 over background = 2.73:1 (axe measured 2.75)', (): void => {
    expect(measure('light', { fg: 'amber-600', bg: 'amber-500', alpha: 0.15, under: 'background' })).toBeCloseTo(2.73, 2);
  });

  it('the measurement reproduces the validator: old dark violet-500 under white = 4.22:1', (): void => {
    const white = oklchToLinearSrgb(0.985, 0, 0);
    const violet500 = oklchToLinearSrgb(0.606, 0.25, 292.717);
    expect(ratio(white, violet500)).toBeCloseTo(4.22, 2);
  });
});

/**
 * Non-text state indicators (WCAG 1.4.11, 3:1; v0.7.0 audit GAP 11): an
 * icon whose COLOR shows a state must reach 3:1 on every surface it sits
 * on, hover fill included, in both themes. axe does not measure icons, so
 * this gate reads the class straight from the source. The case: the site
 * picker's pressed "preferred" star, `text-amber-500`, 2.05:1 on the light
 * canvas. Its color must be a token, so both themes are pinned here.
 */
const NON_TEXT = 3;

const STATE_ICONS: readonly { readonly name: string; readonly file: string; readonly className: RegExp }[] = [
  { name: 'pressed "preferred site" star', file: 'components/SiteRow.tsx', className: /isPreferred === true \? 'text-([a-z]+(?:-[a-z0-9]+)*)'/ },
];

describe('non-text state indicators (WCAG 1.4.11 3:1) — both themes', (): void => {
  for (const icon of STATE_ICONS) {
    const source = readFileSync(join(webRoot, 'src', icon.file), 'utf8');
    const color = icon.className.exec(source)?.[1] ?? '';

    it(`${icon.name}: its color is a theme token, read from ${icon.file}`, (): void => {
      expect(color, `${icon.file}: no class matched ${String(icon.className)}`).not.toBe('');
      expect(THEMES.dark.has(color) && THEMES.light.has(color), `text-${color} is not a token in both themes`).toBe(true);
    });

    for (const theme of ['dark', 'light'] as const) {
      it(`${theme}: ${icon.name} reaches 3:1 on every surface`, (): void => {
        const failing = SURFACES.map((bg): string => `text-${color} on ${bg} = ${measure(theme, { fg: color, bg }).toFixed(2)}`).filter(
          (line): boolean => Number(line.split(' = ')[1]) < NON_TEXT,
        );
        expect(failing).toEqual([]);
      });
    }
  }

  it('the measurement reproduces the review: light amber-500 on the canvas = 2.05:1', (): void => {
    expect(measure('light', { fg: 'amber-500', bg: 'background' })).toBeCloseTo(2.05, 2);
  });
});

/** opacity-NN utilities on text-bearing elements in web/src (vendored ui/ excluded). */
function opacityDims(): { file: string; line: number; alpha: number }[] {
  const srcRoot = join(webRoot, 'src');
  const out: { file: string; line: number; alpha: number }[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== 'ui') {
          walk(path);
        }
        continue;
      }
      if (!name.endsWith('.tsx')) {
        continue;
      }
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((text, index): void => {
          // A disabled control is exempt from 1.4.3 and from axe: its
          // inactive style is `pointer-events-none` or `cursor-not-allowed`
          // (the element carries disabled / aria-disabled). The variants
          // `disabled:` / `data-[disabled]:` never match the lookbehind
          // below. Fades (opacity-0/100) are transitions, not a resting state.
          if (/pointer-events-none|cursor-not-allowed/.test(text)) {
            return;
          }
          for (const m of text.matchAll(/(?<![\w:-])opacity-(\d+)\b/g)) {
            const alpha = Number(m[1]) / 100;
            if (alpha > 0 && alpha < 1) {
              out.push({ file: path.slice(srcRoot.length + 1), line: index + 1, alpha });
            }
          }
        });
    }
  };
  walk(srcRoot);
  return out;
}

describe('the dim state keeps AA (composited, both themes)', (): void => {
  it('the shared DIMMED class is a text token, not an opacity, and that token passes on every surface', (): void => {
    expect(DIMMED).not.toMatch(/opacity-/);
    const token = /text-([a-z-]+)/.exec(DIMMED)?.[1] ?? '';
    for (const theme of ['dark', 'light'] as const) {
      for (const s of SURFACES) {
        expect(measure(theme, { fg: token, bg: s }), `${theme}: ${token} on ${s}`).toBeGreaterThanOrEqual(AA);
      }
    }
  });

  it('no text container in web/src dims by opacity below AA (every pair re-composited at that opacity)', (): void => {
    const failing: string[] = [];
    for (const dim of opacityDims()) {
      for (const theme of ['dark', 'light'] as const) {
        for (const under of ['background', 'card']) {
          for (const p of pairs()) {
            const value = measure(theme, p, dim.alpha, under);
            if (value < AA) {
              failing.push(`${dim.file}:${String(dim.line)} opacity-${String(dim.alpha * 100)} ${theme}: ${label(p)} over ${under} = ${value.toFixed(2)}`);
              break;
            }
          }
        }
      }
    }
    expect(failing).toEqual([]);
  });
});

/**
 * FORBIDDEN fills: token pairs that are below AA by design and must never
 * be rendered as text-on-fill. `--success` and `--warning` are tint and
 * text colors only (bg-success/5, text-success). Their *-foreground on
 * the solid fill measures 2.36:1 (dark success) and lower for warning.
 * Pinned here so nobody reaches for `bg-success text-success-foreground`
 * later (PR #23 review, round 2).
 */
const FORBIDDEN_FILLS = ['success', 'warning'] as const;

/**
 * Story 61 (PR #23 round-3 gap): a near-solid alpha (`bg-success/90`,
 * `/[0.75]`, `/60%`) paints the same sub-AA pair as the solid fill, and
 * a CSS `@apply` or `var(--success)` background bypassed a .ts/.tsx-only
 * scan. Tints (alpha below 50) stay allowed: they carry the token's text
 * color, never its *-foreground.
 */
function forbiddenFillPattern(fill: string): RegExp {
  const nearSolid = String.raw`(?:/(?:[5-9]\d|100)|/\[(?:0?\.[5-9]\d*|1(?:\.0*)?|[5-9]\d%|100%)\])`;
  return new RegExp(
    [
      String.raw`(?<![\w-])bg-${fill}${nearSolid}?(?![\w/-])`,
      String.raw`text-${fill}-foreground`,
      // A CSS background stays inside its declaration ([^;{}]: the last
      // one in a block may omit `;`). A bare var() is the solid fill; in
      // color-mix() the token's share decides: 50% and up (or no share,
      // which defaults to 50% or more) is near-solid, below is a tint.
      String.raw`background(?:-color)?\s*:(?![^;{}]*color-mix)[^;{}]*var\(\s*--${fill}\s*\)`,
      String.raw`background(?:-color)?\s*:[^;{}]*color-mix\([^;{}]*var\(\s*--${fill}\s*\)\s*(?:(?:[5-9]\d(?:\.\d+)?|100(?:\.0+)?)%|(?=[,)]))`,
    ].join('|'),
  );
}

function styledSources(): { file: string; text: string }[] {
  const srcRoot = join(webRoot, 'src');
  const out: { file: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        walk(path);
      } else if (name.endsWith('.tsx') || name.endsWith('.ts') || name.endsWith('.css')) {
        out.push({ file: path.slice(srcRoot.length + 1), text: readFileSync(path, 'utf8') });
      }
    }
  };
  walk(srcRoot);
  return out;
}

describe('forbidden fills stay unused', (): void => {
  for (const fill of FORBIDDEN_FILLS) {
    it(`${fill}-foreground on solid ${fill} is below AA (why it is forbidden), and web/src never paints it`, (): void => {
      const worst = Math.min(
        measure('dark', { fg: `${fill}-foreground`, bg: fill }),
        measure('light', { fg: `${fill}-foreground`, bg: fill }),
      );
      expect(worst).toBeLessThan(AA);
      const solid = forbiddenFillPattern(fill);
      const sources = styledSources();
      expect(sources.some((f): boolean => f.file === 'styles/tokens.css')).toBe(true);
      const hits = sources.filter((f): boolean => solid.test(f.text)).map((f): string => f.file);
      expect(hits).toEqual([]);
    });
  }

  it('the scan catches near-solid alphas and CSS fills, and lets tints through (story 61)', (): void => {
    const solid = forbiddenFillPattern('success');
    const caught = [
      'className="bg-success text-white"',
      'className="bg-success/90 text-white"',
      'className="hover:bg-success/50"',
      'className="bg-success/100"',
      'className="bg-success/[0.75]"',
      'className="bg-success/[80%]"',
      '.ok { @apply bg-success/90 text-white; }',
      '.ok { background-color: var(--success); }',
      '.ok { background: color-mix(in oklab, var(--success) 90%, transparent); }',
      '.ok { background: color-mix(in oklab, var(--success) 50%, transparent) }',
      '.ok { background: color-mix(in srgb, var(--success), white) }',
      '.ok { background: var(--success) }',
      'className="text-success-foreground"',
    ];
    const allowed = [
      'className="bg-success/5"',
      'className="bg-success/10 text-success"',
      'className="bg-success/40"',
      'className="bg-success/[0.15]"',
      'className="border-success/40 text-success"',
      'className="bg-successor"',
      '.ok { color: var(--success); }',
      // PR #45 review: a color-mix tint, and a rule that ends without `;`
      // followed by a text-color rule in the next block
      '.a{background: color-mix(in oklab, var(--success) 10%, transparent);}',
      '.a { background: color-mix(in oklab, var(--success) 49.5%, transparent) }',
      '.a { background: var(--card) }\n.b { color: var(--success); }',
      '.a { background: var(--card) } .b { color: var(--success) }',
    ];
    expect(caught.filter((line): boolean => !solid.test(line))).toEqual([]);
    expect(allowed.filter((line): boolean => solid.test(line))).toEqual([]);
  });
});

/**
 * Links in running text (WCAG 1.4.1, axe `link-in-text-block`; story 56,
 * mobile lens P2-6): a link inside a sentence must differ from the text
 * around it by 3:1, or carry a non-color cue. The accent token cannot
 * reach 3:1 against the body text tokens: both must reach 4.5:1 on the
 * same surface, which squeezes them together (the onboarding's
 * "Settings → Favorites" link measured 1.11:1 against its muted
 * sentence in dark). So every `text-primary` link carries a resting
 * underline — `hover:underline` alone is invisible on touch.
 */
const LINK_IN_TEXT = 3;

function primaryLinkClasses(): { file: string; line: number; className: string }[] {
  const out: { file: string; line: number; className: string }[] = [];
  for (const source of styledSources()) {
    if (!source.file.endsWith('.tsx') || source.file.startsWith('components/ui/')) {
      continue;
    }
    // Every <a …> opening tag (attributes may span lines; JSX arrow
    // bodies inside attributes never hold a className before it).
    for (const m of source.text.matchAll(/<a\b(?:[^>]|=>)*?className=(?:"([^"]*)"|\{'([^']*)'\})/g)) {
      const className = m[1] ?? m[2] ?? '';
      if (/(?<![\w:-])text-primary(?![\w/-])/.test(className)) {
        out.push({ file: source.file, line: source.text.slice(0, m.index).split('\n').length, className });
      }
    }
  }
  return out;
}

describe('links in running text are not told apart by color alone (WCAG 1.4.1)', (): void => {
  it('primary vs the body text tokens is below 3:1 in some theme (why the underline is required)', (): void => {
    const measured = (['dark', 'light'] as const).flatMap((theme): number[] =>
      ['foreground', 'muted-foreground'].map((body): number => {
        const t = THEMES[theme];
        return ratio(t.get('primary') as Rgb, t.get(body) as Rgb);
      }),
    );
    expect(Math.min(...measured)).toBeLessThan(LINK_IN_TEXT);
  });

  it('the measurement reproduces the lens: dark primary in the muted onboarding sentence = 1.11:1', (): void => {
    const t = THEMES.dark;
    expect(ratio(t.get('primary') as Rgb, t.get('muted-foreground') as Rgb)).toBeCloseTo(1.11, 1);
  });

  it('every text-primary link in web/src carries a resting underline (not hover-only)', (): void => {
    const links = primaryLinkClasses();
    // The scan must see the onboarding links it exists for.
    expect(links.some((l): boolean => l.file.endsWith('onboarding/OnboardingFlow.tsx'))).toBe(true);
    const bare = links
      .filter((l): boolean => !/(?<![\w:-])underline(?![\w-])/.test(l.className))
      .map((l): string => `${l.file}:${String(l.line)} "${l.className}"`);
    expect(bare).toEqual([]);
  });
});
