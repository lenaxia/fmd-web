// @vitest-environment node
/**
 * The vocabulary gate (site-vocabulary-gate.test.ts) reads string
 * literals and whole template literals; `+` concatenation splits copy
 * into fragments it cannot see (PR #14 review, suggestion b). The root
 * ESLint config therefore refuses concatenated strings in web/src —
 * this pins that the rule is live for web sources, using the real
 * config, and that the shipped web/src is clean under it.
 */
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

async function ruleIds(code: string, filePath: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: ROOT });
  const [result] = await eslint.lintText(code, { filePath: `${ROOT}${filePath}` });
  return (result?.messages ?? []).map((m): string => m.ruleId ?? '(none)');
}

describe('web/src copy cannot be built by string concatenation', (): void => {
  it('literal + value is refused (prefer-template)', async (): Promise<void> => {
    const code = "export function label(t: string): string {\n  return 'Add ' + t + ' to favorites';\n}\n";
    expect(await ruleIds(code, 'web/src/pages/__concat-probe.tsx')).toContain('prefer-template');
  });

  it('literal + literal is refused (no-useless-concat)', async (): Promise<void> => {
    const code = "export const category: string = 'H-' + 'Sites';\n";
    expect(await ruleIds(code, 'web/src/components/__concat-probe.ts')).toContain('no-useless-concat');
  });

  it('a template literal passes', async (): Promise<void> => {
    const code = 'export function label(t: string): string {\n  return `Add ${t} to favorites`;\n}\n';
    expect(await ruleIds(code, 'web/src/pages/__concat-probe.tsx')).toEqual([]);
  });

  it('the shipped web/src has no concatenated strings', async (): Promise<void> => {
    const eslint = new ESLint({ cwd: ROOT });
    const results = await eslint.lintFiles(['web/src/**/*.ts', 'web/src/**/*.tsx']);
    const hits = results.flatMap((r) =>
      r.messages
        .filter((m): boolean => m.ruleId === 'prefer-template' || m.ruleId === 'no-useless-concat')
        .map((m): string => `${r.filePath}:${String(m.line)}`),
    );
    expect(hits).toEqual([]);
  }, 120_000);
});
