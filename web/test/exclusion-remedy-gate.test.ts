/**
 * Exclusion-remedy gate (UX-WORKFLOWS I2 — the grep-gated acceptance
 * test): NO surface may tell a user a site was skipped without
 * carrying the remedy as an action. This is the v0.4.1 owner-reported
 * defect made structurally impossible: any component that renders
 * exclusion messaging ("no catalog installed", "sites skipped", the
 * excluded-sites row) must render the install remedy with it.
 *
 * HOW (the user-visible-strings gate's AST method — comments are
 * syntax trivia, invisible to the scan, so documentation of the
 * exclusion semantics in code comments never false-positives):
 * walk web/src's TypeScript AST, collect USER-VISIBLE text (string
 * literals, template spans, JSX text), and flag any FILE whose
 * visible text matches the exclusion vocabulary while the same
 * file's visible text lacks the remedy vocabulary ('Install site
 * catalogs' / 'Install catalog' / the shared hand-off action).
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

/** Exclusion vocabulary: a surface TELLING the user a site was skipped. */
const EXCLUSION_PATTERNS: readonly RegExp[] = [
  /no catalog installed/i,
  /no local catalog/i,
  /excluded from the all-sites search/i,
  /sites skipped/i,
];

/**
 * Remedy vocabulary: the action the exclusion carries (R1's labeled
 * hand-off, R4's row-level action, or the surface embedding the
 * shared hand-off component).
 */
const REMEDY_PATTERNS: readonly RegExp[] = [
  /install site catalogs/i,
  /install catalog/i,
  /install-catalogs-handoff/i,
  /InstallCatalogsHandoff/i,
  /InstallCatalogButton/i,
  /InstallCatalogCore/i,
];

describe('exclusion-remedy gate (I2: no dead-end exclusion messaging)', (): void => {
  it('every file rendering exclusion text also renders the install remedy', (): void => {
    const violations: string[] = [];
    for (const file of sourceFiles(srcRoot)) {
      const texts: readonly VisibleText[] = visibleTexts(file);
      const exclusionHits: readonly VisibleText[] = texts.filter((t): boolean =>
        EXCLUSION_PATTERNS.some((re): boolean => re.test(t.text)),
      );
      if (exclusionHits.length === 0) {
        continue;
      }
      const hasRemedy: boolean = texts.some((t): boolean =>
        REMEDY_PATTERNS.some((re): boolean => re.test(t.text)),
      );
      if (!hasRemedy) {
        violations.push(
          `${file.replace(srcRoot, 'src')} renders exclusion messaging (${exclusionHits
            .map((t): string => `${String(t.line)}:${JSON.stringify(t.text.trim().slice(0, 60))}`)
            .join(', ')}) without the install remedy — I2: every exclusion carries its remedy as an action (R1/R4).`,
        );
      }
    }
    expect(
      violations,
      `dead-end exclusion surfaces:\n${violations.join('\n')}`,
    ).toEqual([]);
  });

  it('the gate scans the expected surface (the excluded chips component is watched)', (): void => {
    const files: string[] = sourceFiles(srcRoot);
    const chips: string = files.find((f): boolean => f.endsWith('catalog/UnionSearchChips.tsx')) ?? '';
    expect(chips).not.toBe('');
    const texts: readonly VisibleText[] = visibleTexts(chips);
    expect(texts.some((t): boolean => /no catalog installed/i.test(t.text))).toBe(true);
    // The remedy evidence: the labeled action text OR the shared
    // hand-off component's import (the embedded action's provenance).
    expect(texts.some((t): boolean => /install site catalogs|installcatalogshandoff/i.test(t.text))).toBe(true);
  });
});
