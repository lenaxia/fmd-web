/**
 * Site-vocabulary gate (UX-WORKFLOWS I1 — one concept one word): the
 * user-facing word for a manga source is SITE — never 'website',
 * 'module' or 'source'. Those three are the internal/engine vocabulary
 * (the Lua module ecosystem, the FMD2 "Website" column, the wire ids)
 * and must not leak into rendered copy: one concept, one word.
 *
 * HOW this gate finds only USER-VISIBLE text (the exclusion-remedy
 * gate's AST method, sharpened with context): comments are syntax
 * trivia — invisible by construction — and so is every string that
 * only NAMES something for the machine:
 *   - import specifiers, element-access keys (raw['website']) and
 *     literal-type members (type X = 'module') are skipped;
 *   - JSX attribute values are visible UNLESS the attribute is a
 *     machine channel (className/class/id/htmlFor/key/name/type/
 *     value/testId/listId/rowClassName/…, any data-*, and every
 *     aria-* except the text-bearing five);
 *   - object-literal properties under machine keys (id/queryKey/
 *     path/url/kind/section/status/code/file/…) are skipped, while
 *     copy keys (label/title/description/placeholder/error/blurb/
 *     hint/…) stay visible; unknown keys inherit the enclosing
 *     context;
 *   - URL/API vocabulary (strings starting with '#/', '/api/' or a
 *     scheme) is skipped — URL-as-truth (?section=websites, module
 *     ids in URLs) is API, not copy, and stays byte-stable.
 * Everything else — JSX text, toast/status strings, aria-labels,
 * labels and template spans in copy positions — is scanned for the
 * banned words, minus the REVIEWED ALLOWLIST below (each entry is a
 * genuinely technical string, justified in place).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const srcRoot: string = fileURLToPath(new URL('../src', import.meta.url));

/** Recursively collect web/src source files (*.ts/*.tsx, not *.d.ts). */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full: string = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
    } else if ((entry.endsWith('.ts') || entry.endsWith('.tsx')) && !entry.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** One piece of user-readable text with its provenance. */
interface VisibleText {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

/** JSX attributes that carry machine values, never prose. */
const INVISIBLE_JSX_ATTRIBUTES: ReadonlySet<string> = new Set([
  'accept', 'action', 'autoCapitalize', 'autoComplete', 'autoFocus', 'class', 'className',
  'code', 'dir', 'field', 'form', 'htmlFor', 'id', 'inputMode', 'key', 'lang', 'list',
  'itemKey', 'listId', 'mode', 'name', 'path', 'ref', 'role', 'rowClassName', 'size', 'slot', 'source',
  'spellCheck', 'status', 'tabIndex', 'target', 'testId', 'testid', 'type', 'url', 'value',
  'variant', 'view', 'autoCorrect',
]);

/** The aria attributes whose VALUE is prose the user hears. */
const VISIBLE_ARIA_ATTRIBUTES: ReadonlySet<string> = new Set([
  'aria-label', 'aria-description', 'aria-placeholder', 'aria-roledescription', 'aria-valuetext',
]);

/** Object-literal keys that carry machine values, never prose. */
const INVISIBLE_PROPERTY_KEYS: ReadonlySet<string> = new Set([
  'accept', 'action', 'className', 'class', 'code', 'cursor', 'dir', 'field', 'file', 'filter',
  'href', 'htmlFor', 'icon', 'id', 'ids', 'key', 'kind', 'lang', 'listId', 'mode', 'name',
  'params', 'path', 'query', 'queryKey', 'ref', 'role', 'section', 'slot', 'source', 'state',
  'status', 'testId', 'testid', 'to', 'type', 'url', 'value', 'variant', 'view', 'from',
]);

/** Object-literal keys that carry prose by convention in this codebase. */
const VISIBLE_PROPERTY_KEYS: ReadonlySet<string> = new Set([
  'ariaLabel', 'blurb', 'content', 'description', 'detail', 'emptyTitle', 'error', 'hint',
  'label', 'listLabel', 'message', 'placeholder', 'summary', 'text', 'title', 'toggleLabel',
  'why', 'reason',
]);

/** Strings that are pure URL/API vocabulary (URL-as-truth, not copy). */
function isUrlVocabulary(text: string): boolean {
  return (
    text.startsWith('#/') ||
    text.startsWith('/api/') ||
    text.startsWith('ws://') ||
    text.startsWith('wss://') ||
    text.startsWith('http://') ||
    text.startsWith('https://') ||
    text.startsWith('mailto:')
  );
}

/**
 * What a walk collects:
 *   - 'site'       — the original I1 site-word scan: string literals,
 *                    template SPANS and JSX text in visible positions;
 *   - 'pairs'      — the story-29 pair scan: the same, but a template
 *                    literal is matched as ONE text (every `${}` is a
 *                    `${…}` placeholder, so `Added ${t} to favorites`
 *                    cannot hide behind the split), and object-literal
 *                    values count as copy under every key except the
 *                    narrow machine set below (a `{ name: 'Add to
 *                    favorites' }` label rendered elsewhere is still a
 *                    label);
 *   - 'categories' — raw FMD2 category reads that reach the screen.
 */
type WalkMode = 'site' | 'pairs' | 'categories';

/** Object keys that are machine values even for the pair scan. */
const PAIR_MACHINE_PROPERTY_KEYS: ReadonlySet<string> = new Set([
  'className', 'class', 'cursor', 'file', 'href', 'htmlFor', 'icon', 'id', 'ids', 'key', 'kind',
  'listId', 'path', 'query', 'queryKey', 'ref', 'testId', 'testid', 'to', 'type', 'url',
]);

/** Calls that turn a raw category into its display word. */
const CATEGORY_DISPLAY_CALLS: ReadonlySet<string> = new Set(['categoryLabel', 'languageOf']);

/**
 * Does a RENDERED expression carry a raw category? A `.category` /
 * `['category']` read or a bare `category` identifier (a destructured
 * prop) anywhere in it — `String(m.category)`, `a ?? m.category` — except
 * under categoryLabel(…)/languageOf(…), and never inside a nested
 * function (an onClick body is behavior, not text).
 */
function carriesRawCategory(expr: ts.Node | undefined): boolean {
  if (expr === undefined) {
    return false;
  }
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
    return false;
  }
  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && CATEGORY_DISPLAY_CALLS.has(expr.expression.text)) {
    return false;
  }
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'category') {
    return true;
  }
  if (
    ts.isElementAccessExpression(expr) &&
    ts.isStringLiteralLike(expr.argumentExpression) &&
    expr.argumentExpression.text === 'category'
  ) {
    return true;
  }
  if (ts.isIdentifier(expr) && expr.text === 'category') {
    return true;
  }
  let found = false;
  expr.forEachChild((child): void => {
    if (!found && !(ts.isPropertyAccessExpression(expr) && child === expr.name)) {
      found = carriesRawCategory(child);
    }
  });
  return found;
}

/** AST walk over one source text (the gate's files AND its planted fixtures). */
function visibleTextsOfSource(file: string, source: string, mode: WalkMode): VisibleText[] {
  const sf: ts.SourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: VisibleText[] = [];
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const record = (node: ts.Node, text: string): void => {
    if (mode === 'categories') {
      return;
    }
    if (isUrlVocabulary(text)) {
      return;
    }
    found.push({ file, line: lineOf(node), text });
  };
  const visit = (node: ts.Node, invisible: boolean): void => {
    if (ts.isImportDeclaration(node)) {
      // the module specifier names a file, never prose
      return;
    }
    if (ts.isJsxAttribute(node)) {
      const name: string = node.name.getText(sf);
      const machine: boolean =
        INVISIBLE_JSX_ATTRIBUTES.has(name) ||
        name.startsWith('data-') ||
        (name.startsWith('aria-') && !VISIBLE_ARIA_ATTRIBUTES.has(name));
      node.forEachChild((child): void => {
        visit(child, invisible || machine);
      });
      return;
    }
    if (ts.isPropertyAssignment(node)) {
      const key: string = node.name.getText(sf).replace(/^['"]|['"]$/g, '');
      const childInvisible: boolean =
        mode === 'pairs'
          ? PAIR_MACHINE_PROPERTY_KEYS.has(key)
          : invisible
            ? true
            : INVISIBLE_PROPERTY_KEYS.has(key)
              ? true
              : VISIBLE_PROPERTY_KEYS.has(key)
                ? false
                : invisible;
      node.forEachChild((child): void => {
        // the NAME is not prose; only the initializer subtree matters
        if (child !== node.name) {
          visit(child, childInvisible);
        }
      });
      return;
    }
    if (ts.isElementAccessExpression(node)) {
      // raw['website'] — a property name, not prose
      node.forEachChild((child): void => {
        visit(child, child !== node.expression ? true : invisible);
      });
      return;
    }
    if (invisible) {
      node.forEachChild((child): void => {
        visit(child, true);
      });
      return;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      // `x === 'h-sites'` compares a machine value — the operand is never shown
      const compared: boolean =
        ts.isBinaryExpression(node.parent) &&
        [
          ts.SyntaxKind.EqualsEqualsEqualsToken,
          ts.SyntaxKind.ExclamationEqualsEqualsToken,
          ts.SyntaxKind.EqualsEqualsToken,
          ts.SyntaxKind.ExclamationEqualsToken,
        ].includes(node.parent.operatorToken.kind);
      if (!ts.isLiteralTypeNode(node.parent) && !compared) {
        record(node, node.text);
      }
      return;
    }
    if (mode === 'pairs' && ts.isTemplateExpression(node)) {
      // the WHOLE template, substitutions as placeholders
      record(node, node.head.text + node.templateSpans.map((span): string => `\${…}${span.literal.text}`).join(''));
      for (const span of node.templateSpans) {
        visit(span.expression, false);
      }
      return;
    }
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      record(node, node.text);
      return;
    }
    if (node.kind === ts.SyntaxKind.JsxText) {
      record(node, node.getText(sf));
      return;
    }
    if (mode === 'categories' && (ts.isJsxExpression(node) || ts.isTemplateSpan(node)) && carriesRawCategory(node.expression)) {
      // a JSX child, a VISIBLE attribute value (title / aria-label / a
      // label prop — machine attributes never reach this branch) or a
      // copy template span
      found.push({ file, line: lineOf(node), text: node.getText(sf) });
      return;
    }
    node.forEachChild((child): void => {
      visit(child, false);
    });
  };
  visit(sf, false);
  return found;
}

/** The site-word scan of one web/src file (the original gate). */
function visibleTexts(file: string): VisibleText[] {
  return visibleTextsOfSource(file, readFileSync(file, 'utf8'), 'site');
}

/**
 * The banned vocabulary: 'website' / 'module' / 'source' where SITE is
 * the concept. Word-boundary match (case-insensitive) so identifiers
 * like moduleId / moduleid never false-positive.
 */
const BANNED: RegExp = /\b(websites?|modules?|sources?)\b/i;

/**
 * REVIEWED ALLOWLIST — genuinely technical strings that are (or ride
 * in) visible copy without naming the site concept. Every entry needs
 * its justification; adding one is a review decision, not a fix.
 */
const ALLOWLIST: readonly { readonly id: string; readonly re: RegExp; readonly why: string }[] = [
  {
    id: 'section-url-id',
    re: /^websites$/,
    why: 'the Settings section URL id — ?section=websites is API, not copy (byte-stable per the URL-as-truth contract)',
  },
  {
    id: 'fmd2-filename-token',
    re: /%WEBSITE%/,
    why: 'the FMD2 filename-template token vocabulary (the placeholder users type; a server-side contract)',
  },
  {
    id: 'fmd2-export-fields',
    re: /FMD2 export field\s*names/,
    why: 'the literal FMD2 favorites-export JSON field names (moduleid/website/link/title) documented for the import contract',
  },
  {
    id: 'fmd2-data-files',
    re: /modules\.json/,
    why: 'literal FMD2 data-dir file names in the import card copy',
  },
  {
    id: 'source-of-truth',
    re: /source\s+of\s+truth/i,
    why: 'the data-authority idiom — not the site concept',
  },
];

const allowlisted = (text: string): boolean => ALLOWLIST.some((a): boolean => a.re.test(text));

/**
 * I1's OTHER pairs (story 29, ux-desktop D-20 / ux-mobile-a11y F16+C5):
 * the same AST walk, one concept one word for every pair the audit
 * found mixed on screen. Each rule names the canonical word; the
 * banned spellings are the drift the validated reports quoted.
 *   - FOLLOW: following a series is the verb ('Follow' / 'Following'
 *     / 'Unfollow'); 'Favorites' stays the DESTINATION's name (the nav
 *     tab, I4) — never 'Add to favorites' / 'In favorites' / 'Remove
 *     favorite' as the action or state.
 *   - DOWNLOAD: the chapter action is 'Download'; 'enqueue' is the
 *     engine verb (the queue itself is still called the Queue).
 *   - ADULT: the content-rating word is 'Adult'; 'H-Sites' is FMD2's
 *     raw category id (shown through categoryLabel, never verbatim)
 *     and 'H / adult' the old facet label.
 */
const PAIR_RULES: readonly { readonly word: string; readonly re: RegExp }[] = [
  { word: 'Follow', re: /\b(add(s|ed|ing)?|remov(e|es|ed|ing))\b[^.;:!?]*\bfavou?rites?\b/i },
  { word: 'Following', re: /\b(in|from) (your )?favou?rites\b/i },
  { word: 'Download', re: /\benqueu(e|es|ed|eing|ing)\b/i },
  { word: 'Adult', re: /\bH-Sites\b|\bH \/ adult\b/i },
];

/** Raw-category renders of one web/src file. */
function rawCategoryRenders(file: string): VisibleText[] {
  return visibleTextsOfSource(file, readFileSync(file, 'utf8'), 'categories');
}

/** The pair scan of one source text. */
function pairViolations(file: string, source: string): string[] {
  const out: string[] = [];
  for (const visible of visibleTextsOfSource(file, source, 'pairs')) {
    for (const rule of PAIR_RULES) {
      if (rule.re.test(visible.text)) {
        out.push(
          `${visible.file.replace(srcRoot, 'src')}:${String(visible.line)}: ${JSON.stringify(visible.text.trim().slice(0, 90))} — say '${rule.word}' (I1: one concept one word).`,
        );
      }
    }
  }
  return out;
}

describe('workflow-vocabulary gate (I1 pairs: follow · download · adult)', (): void => {
  it('no user-visible string uses the drifted spelling of a canonical word', (): void => {
    const violations: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      violations.push(...pairViolations(file, readFileSync(file, 'utf8')));
    }
    expect(violations, `drifted vocabulary in user-visible copy:\n${violations.join('\n')}`).toEqual([]);
  });

  it('no surface renders a raw FMD2 category id (every category goes through categoryLabel)', (): void => {
    const violations: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      for (const raw of rawCategoryRenders(file)) {
        violations.push(
          `${raw.file.replace(srcRoot, 'src')}:${String(raw.line)}: ${raw.text} — render categoryLabel(…) so 'H-Sites' reads 'Adult'.`,
        );
      }
    }
    expect(violations, `raw category rendered:\n${violations.join('\n')}`).toEqual([]);
  });

  it('the rules bite on the audit quotes (a gate that matches nothing proves nothing)', (): void => {
    const quotes: readonly string[] = [
      'Add to favorites',
      'In favorites',
      'Already in favorites',
      'Remove favorite',
      'Enqueue 2 chapters',
      'Enqueueing…',
      'H-Sites',
      'H / adult',
    ];
    for (const quote of quotes) {
      expect(PAIR_RULES.some((rule): boolean => rule.re.test(quote)), quote).toBe(true);
    }
    const canonical: readonly string[] = ['Follow', 'Following', 'Unfollow', 'Favorites', 'Go to Favorites', 'Download 2 chapters', 'Adult', 'Queue'];
    for (const word of canonical) {
      expect(PAIR_RULES.some((rule): boolean => rule.re.test(word)), word).toBe(false);
    }
  });

  /**
   * PLANTED bypasses (PR #14 review, blocking 2): each fixture is a
   * source text the old gate let through. Every one must now be caught,
   * and the clean twin of each must stay clean, so the gate neither
   * misses nor over-reaches.
   */
  const PLANTED_PAIRS: readonly { readonly name: string; readonly bad: string; readonly good: string }[] = [
    {
      name: 'a toast template split by ${}',
      bad: 'toast.success(`Added ${t} to favorites`);',
      good: 'toast.success(`Following ${t}`);',
    },
    {
      name: 'an aria-label template split by ${}',
      bad: 'export const X = (): JSX.Element => <button aria-label={`Add ${t} to favorites`} />;',
      good: 'export const X = (): JSX.Element => <button aria-label={`Follow ${t}`} />;',
    },
    {
      name: 'a label carried under an object `name:` key',
      bad: "const ACTIONS = [{ name: 'Add to favorites', run }];",
      good: "const ACTIONS = [{ name: 'Follow', run }];",
    },
    {
      name: 'a template middle (two substitutions)',
      bad: 'const s = `${n} chapters — enqueued for ${t}`;',
      good: 'const s = `${n} chapters — downloading for ${t}`;',
    },
  ];
  for (const fixture of PLANTED_PAIRS) {
    it(`the pair scan catches ${fixture.name}`, (): void => {
      expect(pairViolations('planted.tsx', fixture.bad)).not.toEqual([]);
      expect(pairViolations('planted.tsx', fixture.good)).toEqual([]);
    });
  }

  const PLANTED_CATEGORIES: readonly { readonly name: string; readonly bad: string; readonly good: string }[] = [
    { name: 'a title attribute', bad: '<span title={m.category} />', good: '<span title={categoryLabel(m.category)} />' },
    { name: 'an aria-label attribute', bad: '<span aria-label={m.category} />', good: '<span aria-label={categoryLabel(m.category)} />' },
    { name: 'a destructured category child', bad: 'const R = ({ category }) => <b>{category}</b>;', good: 'const R = ({ category }) => <b>{categoryLabel(category)}</b>;' },
    { name: 'a String(…) wrapper', bad: '<b>{String(m.category)}</b>', good: '<b>{String(categoryLabel(m.category))}</b>' },
    { name: "an m['category'] read", bad: "<b>{m['category']}</b>", good: "<b>{categoryLabel(m['category'])}</b>" },
    { name: 'a label-ish prop', bad: '<Chip label={m.category} />', good: '<Chip label={categoryLabel(m.category)} />' },
    { name: 'a template span', bad: 'const s = `in ${m.category}`;', good: 'const s = `in ${categoryLabel(m.category)}`;' },
  ];
  for (const fixture of PLANTED_CATEGORIES) {
    it(`the raw-category scan catches ${fixture.name}`, (): void => {
      expect(visibleTextsOfSource('planted.tsx', fixture.bad, 'categories')).not.toEqual([]);
      expect(visibleTextsOfSource('planted.tsx', fixture.good, 'categories')).toEqual([]);
    });
  }

  it('the raw-category scan leaves behavior and machine channels alone', (): void => {
    const machine: readonly string[] = [
      '<b key={m.category} data-cat={m.category} aria-pressed={sel.includes(m.category)} />',
      '<button onClick={(): void => toggle(m.category)}>x</button>',
      'const params = { cats: m.category };',
    ];
    for (const source of machine) {
      expect(visibleTextsOfSource('planted.tsx', source, 'categories'), source).toEqual([]);
    }
  });
});

/**
 * Developer-jargon gate (story 56, mobile lens P2-5 — extends story 29's
 * pair scan): words for the plumbing, not the user's task, must not
 * reach rendered copy. Each rule names what the screen says instead.
 * The same AST walk as the pair scan (comments, machine attributes and
 * URL vocabulary are invisible; template literals match as one text).
 */
const JARGON_RULES: readonly { readonly say: string; readonly re: RegExp }[] = [
  { say: "'Live updates' (the transport is not the user's concern)", re: /\bevent[ -]stream\b/i },
  { say: "'caught up after a connection gap'", re: /\bmissed[- ]event\b/i },
  { say: "'not working' (the raw registry flag belongs in the tooltip)", re: /\bknown broken:/i },
  { say: 'what the user gets (no internal design vocabulary)', re: /\bone decision\b/i },
];

function jargonViolations(file: string, source: string): string[] {
  const out: string[] = [];
  for (const visible of visibleTextsOfSource(file, source, 'pairs')) {
    for (const rule of JARGON_RULES) {
      if (rule.re.test(visible.text)) {
        out.push(
          `${visible.file.replace(srcRoot, 'src')}:${String(visible.line)}: ${JSON.stringify(visible.text.trim().slice(0, 90))} — say ${rule.say}.`,
        );
      }
    }
  }
  return out;
}

describe('developer-jargon gate (story 56: plain words on user screens)', (): void => {
  it('no user-visible string uses plumbing vocabulary', (): void => {
    const violations: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      violations.push(...jargonViolations(file, readFileSync(file, 'utf8')));
    }
    expect(violations, `developer jargon in user-visible copy:\n${violations.join('\n')}`).toEqual([]);
  });

  it('the rules bite on the lens quotes, and leave the plain replacements alone', (): void => {
    const quotes: readonly string[] = [
      'Job queue with live progress over the event stream.',
      'Event stream: Live · resynced after missed-event window',
      'known broken: madara.run_html_load',
      'one decision — the scheduler checks for new chapters from here on',
    ];
    for (const quote of quotes) {
      expect(JARGON_RULES.some((rule): boolean => rule.re.test(quote)), quote).toBe(true);
    }
    const plain: readonly string[] = [
      'Your downloads, with live progress.',
      'Live updates: On · caught up after a connection gap',
      'not working',
      'Following checks for new chapters automatically',
      'Known broken upstream; opening it is disabled until an upstream fix lands.',
    ];
    for (const text of plain) {
      expect(JARGON_RULES.some((rule): boolean => rule.re.test(text)), text).toBe(false);
    }
  });

  it('a planted jargon label is caught; comments are not copy', (): void => {
    const bad = "export const X = (): JSX.Element => <p>Event stream: {label}</p>;";
    const good = "// the event stream feeds this\nexport const X = (): JSX.Element => <p>Live updates: {label}</p>;";
    expect(jargonViolations('planted.tsx', bad).length).toBeGreaterThan(0);
    expect(jargonViolations('planted.tsx', good)).toEqual([]);
  });
});

describe('site-vocabulary gate (I1: one concept one word — the word is site)', (): void => {
  it('no user-visible string says website/module/source where the concept is a site', (): void => {
    const violations: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      for (const visible of visibleTexts(file)) {
        if (BANNED.test(visible.text) && !allowlisted(visible.text)) {
          violations.push(
            `${visible.file.replace(srcRoot, 'src')}:${String(visible.line)}: ${JSON.stringify(visible.text.trim().slice(0, 90))} — say 'site' (I1: one concept one word; see the allowlist in this gate for the reviewed exceptions).`,
          );
        }
      }
    }
    expect(
      violations,
      `website/module/source leaked into user-visible copy:\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  it('the audit findings stay fixed (the gate watches the surfaces I1 named)', (): void => {
    const files: string[] = sourceFiles(srcRoot);
    const settings: string = files.find((f): boolean => f.endsWith('pages/SettingsPage.tsx')) ?? '';
    expect(settings).not.toBe('');
    const settingsTexts: readonly VisibleText[] = visibleTexts(settings);
    // the Settings section nav chip + registry heading read 'Sites'
    expect(settingsTexts.some((t): boolean => t.text === 'Sites')).toBe(true);
    expect(settingsTexts.some((t): boolean => /^Sites \(/.test(t.text.trim()))).toBe(true);
    expect(settingsTexts.some((t): boolean => t.text === 'Websites')).toBe(false);
    // the module-list loading / empty / no-match lines say sites
    expect(settingsTexts.some((t): boolean => /No sites match the filters/.test(t.text))).toBe(true);

    const facets: string = files.find((f): boolean => f.endsWith('settings/ModuleFacets.tsx')) ?? '';
    expect(facets).not.toBe('');
    const facetTexts: readonly VisibleText[] = visibleTexts(facets);
    expect(facetTexts.some((t): boolean => t.text === 'Search sites by name or category')).toBe(true);
    expect(facetTexts.some((t): boolean => t.text === 'Search modules by name or category')).toBe(false);

    const attention: string = files.find((f): boolean => f.endsWith('pages/AttentionPage.tsx')) ?? '';
    expect(attention).not.toBe('');
    const attentionTexts: readonly VisibleText[] = visibleTexts(attention);
    expect(attentionTexts.some((t): boolean => /Availability in the Sites registry/.test(t.text))).toBe(true);
  });
});
