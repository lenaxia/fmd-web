/**
 * Install-progress gate (UX-WORKFLOWS R6 — the grep-gated acceptance
 * test): ONE install action = ONE progress experience. No surface may
 * carry its own install-progress toast copy — the canonical copy
 * family lives in ONE shared component (src/components/catalog/
 * install-progress.tsx) and every install surface (the row-level
 * action, the resync sibling, the onboarding installer, the
 * site-browse auto-provision) renders through it.
 *
 * HOW (the user-visible-strings gate's AST method — comments are
 * syntax trivia, invisible to the scan, so the R6 documentation that
 * QUOTES the shared copy in code comments never false-positives):
 * walk web/src's TypeScript AST, collect USER-VISIBLE text (string
 * literals, template spans, JSX text), and flag any file OTHER than
 * the shared component whose visible text matches the install-progress
 * copy vocabulary — the opener, the WS phase copy, the terminal
 * states, or the retired bespoke families (the old resync and
 * auto-provision copy).
 *
 * The exclusion vocabulary ("no catalog installed", "no local catalog
 * installed") is catalog-STATE copy (I2's remedy surface), never
 * progress feedback — the terminal pattern deliberately does not
 * match it (the negative lookbehind).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const srcRoot: string = fileURLToPath(new URL('../src', import.meta.url));
/** THE shared component — the one file allowed to own the copy. */
const SHARED: string = join(srcRoot, 'components', 'catalog', 'install-progress.tsx');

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

/** AST walk: every string literal/template span + JSX text node. */
function visibleTexts(file: string): VisibleText[] {
  const source: string = readFileSync(file, 'utf8');
  const sf: ts.SourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: VisibleText[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      found.push({
        file,
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        text: node.text,
      });
    } else if (
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      found.push({
        file,
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        text: node.text,
      });
    } else if (node.kind === ts.SyntaxKind.JsxText) {
      found.push({
        file,
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        text: node.getText(sf),
      });
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return found;
}

/**
 * The install-progress copy vocabulary. The terminal lookbehind keeps
 * the catalog-STATE exclusion phrases ("no catalog installed", "no
 * local catalog installed") out — they are I2's remedy surface, not
 * progress feedback.
 */
const INSTALL_PROGRESS_PATTERNS: readonly RegExp[] = [
  // The opener (full bespoke copies AND template-tail fragments).
  /installing the .*site catalog/i,
  /site catalog…/,
  // The WS phase copy (straight or curly apostrophe).
  /looking for the site.s list/i,
  /downloading the site.s list/i,
  /unpacking the site.s list/i,
  /finishing up…/,
  // The terminal taxonomy.
  /(?<!no (local )?)catalog installed/i,
  /catalog ready/,
  /catalog install failed/i,
  /no list is available for this site yet/i,
  // The retired bespoke per-site families (a regression to them is a
  // drift). The WHOLE-REGISTRY sync action (POST /api/sync/all —
  // "Catalog sync failed" / "Catalog sync complete: N") is a different
  // action class with its own copy, deliberately not matched here.
  /re-syncing/i,
  /preparing .*site/i,
];

describe('install-progress gate (R6: one install action, one progress experience)', (): void => {
  it('no file outside the shared component carries install-progress copy', (): void => {
    const violations: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      if (file === SHARED) {
        continue;
      }
      const hits: readonly VisibleText[] = visibleTexts(file).filter((t): boolean =>
        INSTALL_PROGRESS_PATTERNS.some((re): boolean => re.test(t.text)),
      );
      if (hits.length > 0) {
        violations.push(
          `${file.replace(srcRoot, 'src')} carries its own install-progress copy (${hits
            .map((t): string => `${String(t.line)}:${JSON.stringify(t.text.trim().slice(0, 60))}`)
            .join(', ')}) — R6: the copy lives in components/catalog/install-progress.tsx and every install surface renders through it.`,
        );
      }
    }
    expect(
      violations,
      `bespoke install-progress copy:\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  it('the gate watches the shared component (the canonical copy is present there)', (): void => {
    const files: string[] = sourceFiles(srcRoot);
    expect(files).toContain(SHARED);
    const texts: readonly VisibleText[] = visibleTexts(SHARED);
    // The opener tail, a phase line, and a terminal each exist as
    // visible copy in the ONE owning file.
    expect(texts.some((t): boolean => /site catalog…/.test(t.text))).toBe(true);
    expect(texts.some((t): boolean => /downloading the site.s list/i.test(t.text))).toBe(true);
    expect(texts.some((t): boolean => /(?<!no (local )?)catalog installed/i.test(t.text))).toBe(true);
    expect(texts.some((t): boolean => /catalog install failed/i.test(t.text))).toBe(true);
  });

  it('the known install surfaces ride the shared module (wiring pin)', (): void => {
    // The row-level action, the resync sibling (settings), the
    // onboarding installer, and the site-browse auto-provision each
    // import the shared experience — the gate's other legs pin the
    // copy; this leg pins the plumbing.
    const consumers: readonly string[] = [
      join(srcRoot, 'components', 'settings', 'InstallCatalogButton.tsx'),
      join(srcRoot, 'pages', 'SettingsPage.tsx'),
      join(srcRoot, 'pages', 'BrowsePage.tsx'),
    ];
    for (const file of consumers) {
      const source: string = readFileSync(file, 'utf8');
      expect(
        /from ['"][^'"]*install-progress['"]/.test(source),
        `${file.replace(srcRoot, 'src')} must import the shared install-progress experience`,
      ).toBe(true);
    }
    // The onboarding installer rides the ROW action (the shared
    // SiteRow carries InstallCatalogButton) — its flow file owns no
    // install machinery of its own.
    const flow: string = readFileSync(
      join(srcRoot, 'components', 'onboarding', 'OnboardingFlow.tsx'),
      'utf8',
    );
    expect(/from ['"][^'"]*InstallCatalogButton['"]/.test(flow)).toBe(false);
    expect(/from ['"][^'"]*SiteRow['"]/.test(flow)).toBe(true);
  });
});
