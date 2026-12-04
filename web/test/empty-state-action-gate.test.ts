/**
 * Empty-state-action gate (UX-WORKFLOWS R7 — the sibling of the
 * exclusion-remedy gate, same AST discipline): NO empty state in the
 * watched families may dead-end — prose without a next-workflow
 * ACTION. The families this gate watches:
 *
 *   - zero results         'No entries' (Browse per-site, search home,
 *                          all-sites union — the search-family states
 *                          landed by tsk-verdant-crown-rushes are
 *                          pinned here too, so regressing them fails)
 *   - the no-list dead end 'No list available for this site' (Browse)
 *   - caught-up            'You're all caught up.' (the inbox card)
 *
 * HOW (the exclusion-remedy gate's method, structural this time —
 * comments are syntax trivia, invisible to the scan): walk web/src's
 * TypeScript AST and collect the empty-state UNITS — every
 * <EmptyState> JSX element (by tag name) whose visible strings match a
 * watched family, and every hand-rolled empty-state card (a JSX
 * element with a DIRECT h1–h4 heading child whose text matches a
 * watched family — the inbox caught-up card is hand-rolled, not
 * EmptyState). Each watched unit must carry an ACTION within its own
 * body: the EmptyState `action` prop, or an interactive descendant
 * (Button, anchor, the shared install hand-off components). A NEW
 * actionless empty state in these families fails this test, not a
 * review.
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

/** The watched families' vocabulary (R7): the empty-state titles and
 * headings the requirement covers. Vocabulary-scoped like the
 * exclusion gate's EXCLUSION_PATTERNS — a family reworded beyond
 * recognition escapes the gate, the same accepted trade. */
const EMPTY_STATE_PATTERNS: readonly RegExp[] = [
  /no entries/i,
  /no list available/i,
  /all caught up/i,
];

/** Interactive surfaces: an action is a CONTROL — the design system
 * Button, an anchor, or the shared install hand-off components (which
 * render buttons). */
const INTERACTION_TAGS: readonly string[] = [
  'a',
  'Button',
  'InstallCatalogsHandoff',
  'InstallCatalogButton',
  'InstallCatalogCore',
  'Link',
];

/** Tag name of a JSX element's opening (or self-closing) tag, when it
 * is a plain identifier (member-expression tags are not ours). */
function tagName(element: ts.JsxOpeningElement | ts.JsxSelfClosingElement): string | undefined {
  const tag = element.tagName;
  return ts.isIdentifier(tag) ? tag.text : undefined;
}

/** Parse a source file (TSX by extension, like the exclusion gate). */
function parse(file: string): ts.SourceFile {
  const source: string = readFileSync(file, 'utf8');
  return ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

/** Every user-visible string inside a node's subtree (string
 * literals, template spans, JSX text — the exclusion gate's
 * user-visible-strings method; comments are invisible by construction). */
function visibleStrings(node: ts.Node): string[] {
  const found: string[] = [];
  const visit = (child: ts.Node): void => {
    if (ts.isStringLiteral(child) || ts.isNoSubstitutionTemplateLiteral(child)) {
      found.push(child.text);
    } else if (
      ts.isTemplateHead(child) ||
      ts.isTemplateMiddle(child) ||
      ts.isTemplateTail(child)
    ) {
      found.push(child.text);
    } else if (ts.isJsxText(child)) {
      found.push(child.getText());
    }
    child.forEachChild(visit);
  };
  visit(node);
  return found;
}

/** Does the node's subtree render an ACTION (an `action` prop on an
 * EmptyState, or any interactive descendant)? */
function hasAction(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node): void => {
    if (found) {
      return;
    }
    if (
      ts.isJsxAttribute(child) &&
      ts.isIdentifier(child.name) &&
      child.name.text === 'action' &&
      child.initializer !== undefined
    ) {
      found = true;
      return;
    }
    if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child)) {
      const opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement = ts.isJsxElement(child)
        ? child.openingElement
        : child;
      if (INTERACTION_TAGS.includes(tagName(opening) ?? '')) {
        found = true;
        return;
      }
    }
    child.forEachChild(visit);
  };
  visit(node);
  return found;
}

/** The combined JSX text of a heading element. */
function headingText(heading: ts.JsxElement): string {
  return heading.children
    .filter(ts.isJsxText)
    .map((child): string => child.getText())
    .join('');
}

/** Is this JSX element a HAND-ROLLED empty-state card — a direct
 * h1–h4 child heading whose text matches a watched family? */
function isWatchedHandRolledCard(node: ts.JsxElement): boolean {
  for (const child of node.children.filter(ts.isJsxElement)) {
    const tag: string | undefined = tagName(child.openingElement);
    if (tag !== undefined && /^h[1-4]$/.test(tag)) {
      const text: string = headingText(child);
      if (EMPTY_STATE_PATTERNS.some((re): boolean => re.test(text))) {
        return true;
      }
    }
  }
  return false;
}

/** One file's actionless watched empty states, as violation strings. */
function scanFile(file: string): string[] {
  const sf: ts.SourceFile = parse(file);
  const violations: string[] = [];
  const rel: string = file.replace(srcRoot, 'src');
  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node)) {
      const tag: string | undefined = tagName(node.openingElement);
      if (tag === 'EmptyState') {
        const hits: string[] = visibleStrings(node).filter((text): boolean =>
          EMPTY_STATE_PATTERNS.some((re): boolean => re.test(text)),
        );
        if (hits.length > 0 && !hasAction(node)) {
          violations.push(
            `${rel} renders a watched EmptyState (${hits
              .map((text): string => JSON.stringify(text.trim().slice(0, 60)))
              .join(', ')}) without a next-workflow action — R7: every empty state names its next workflow action (an action, never prose alone).`,
          );
        }
      } else if (isWatchedHandRolledCard(node) && !hasAction(node)) {
        violations.push(
          `${rel} renders a watched hand-rolled empty-state card without a next-workflow action — R7: every empty state names its next workflow action (an action, never prose alone).`,
        );
      }
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return violations;
}

describe('empty-state-action gate (R7: no dead-end empty states in the watched families)', (): void => {
  it('every watched empty state carries a next-workflow action', (): void => {
    const violations: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      violations.push(...scanFile(file));
    }
    expect(
      violations,
      `actionless empty states:\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  it('the gate scans the expected surface (the three families live in watched files)', (): void => {
    const files: string[] = sourceFiles(srcRoot);
    const browse: string = files.find((f): boolean => f.endsWith('pages/BrowsePage.tsx')) ?? '';
    const inbox: string = files.find((f): boolean => f.endsWith('pages/InboxPage.tsx')) ?? '';
    expect(browse).not.toBe('');
    expect(inbox).not.toBe('');
    // BrowsePage carries BOTH browse families' visible vocabulary (the
    // zero-entries empty state and the no-list panel)…
    const browseTexts: readonly string[] = visibleStrings(parse(browse));
    expect(browseTexts.some((text): boolean => /no entries/i.test(text))).toBe(true);
    expect(browseTexts.some((text): boolean => /no list available/i.test(text))).toBe(true);
    // …and InboxPage carries the caught-up heading. If either file
    // moves or is reworded past the vocabulary, the main scan would
    // pass vacuously — this test makes that a failure instead.
    const inboxTexts: readonly string[] = visibleStrings(parse(inbox));
    expect(inboxTexts.some((text): boolean => /all caught up/i.test(text))).toBe(true);
  });
});
