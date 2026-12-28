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

/** AST walk: string literals / template spans / JSX text in VISIBLE positions only. */
function visibleTexts(file: string, rawCategories = false): VisibleText[] {
  const source: string = readFileSync(file, 'utf8');
  const sf: ts.SourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: VisibleText[] = [];
  const isCategoryRead = (node: ts.Node | undefined): boolean =>
    node !== undefined && ts.isPropertyAccessExpression(node) && node.name.text === 'category';
  const record = (node: ts.Node, text: string): void => {
    if (rawCategories) {
      return;
    }
    if (isUrlVocabulary(text)) {
      return;
    }
    found.push({
      file,
      line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
      text,
    });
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
      const childInvisible: boolean = invisible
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
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      record(node, node.text);
      return;
    }
    if (node.kind === ts.SyntaxKind.JsxText) {
      record(node, node.getText(sf));
      return;
    }
    if (
      rawCategories &&
      ((ts.isJsxExpression(node) &&
        (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent)) &&
        isCategoryRead(node.expression)) ||
        (ts.isTemplateSpan(node) && isCategoryRead(node.expression)))
    ) {
      found.push({ file, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, text: node.getText(sf) });
    }
    node.forEachChild((child): void => {
      visit(child, false);
    });
  };
  visit(sf, false);
  return found;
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

/**
 * Raw FMD2 category ids rendered verbatim: a `.category` property read
 * placed straight into JSX children or a copy template span, in a
 * VISIBLE position (the same context rules as the literal scan — keys,
 * testids and URL params stay raw). The ADULT pair is data-driven (the
 * registry says 'H-Sites'), so the literal scan alone cannot hold it —
 * every rendered category goes through the one display mapping
 * (state/module-facets.ts categoryLabel).
 */
function rawCategoryRenders(file: string): VisibleText[] {
  return visibleTexts(file, true);
}

describe('workflow-vocabulary gate (I1 pairs: follow · download · adult)', (): void => {
  it('no user-visible string uses the drifted spelling of a canonical word', (): void => {
    const violations: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      for (const visible of visibleTexts(file)) {
        for (const rule of PAIR_RULES) {
          if (rule.re.test(visible.text)) {
            violations.push(
              `${visible.file.replace(srcRoot, 'src')}:${String(visible.line)}: ${JSON.stringify(visible.text.trim().slice(0, 90))} — say '${rule.word}' (I1: one concept one word).`,
            );
          }
        }
      }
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
