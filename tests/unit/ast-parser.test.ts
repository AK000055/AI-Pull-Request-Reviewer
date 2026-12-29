import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { analyzeStaticFiles, parseSourceAst } from '../../src/modules/analysis/index.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';

describe('Static Analysis AST Parser (Milestone 4)', () => {
  it('parses valid .js, .jsx, .ts, and .tsx sources strictly with matching ScriptKind and zero program creation', () => {
    const js = parseSourceAst('src/app.js', 'export const ok = 1 + 2;');
    const jsx = parseSourceAst('src/view.jsx', 'export const Card = () => <div>Hello</div>;');
    const tsRes = parseSourceAst(
      'src/service.ts',
      'export const add = (a: number, b: number): number => a + b;',
    );
    const tsx = parseSourceAst(
      'src/panel.tsx',
      'interface Props { title: string }\nexport const Panel = ({ title }: Props) => <h1>{title}</h1>;',
    );

    expect(js.ok).toBe(true);
    if (js.ok) {
      expect(js.scriptKind).toBe(ts.ScriptKind.JS);
      expect(js.language).toBe('javascript');
      expect(js.diagnostics).toHaveLength(0);
    }

    expect(jsx.ok).toBe(true);
    if (jsx.ok) {
      expect(jsx.scriptKind).toBe(ts.ScriptKind.JSX);
      expect(jsx.language).toBe('jsx');
    }

    expect(tsRes.ok).toBe(true);
    if (tsRes.ok) {
      expect(tsRes.scriptKind).toBe(ts.ScriptKind.TS);
      expect(tsRes.language).toBe('typescript');
    }

    expect(tsx.ok).toBe(true);
    if (tsx.ok) {
      expect(tsx.scriptKind).toBe(ts.ScriptKind.TSX);
      expect(tsx.language).toBe('tsx');
    }
  });

  it('rejects unsupported extensions, declaration files, and unsafe traversal paths safely', () => {
    const py = parseSourceAst('scripts/run.py', 'print("hi")');
    expect(py.ok).toBe(false);
    if (!py.ok) {
      expect(py.reason).toBe('unsupported_extension');
      expect(py.sourceFile).toBeNull();
    }

    const dts = parseSourceAst('src/types.d.ts', 'export interface X { a: string }');
    expect(dts.ok).toBe(false);
    if (!dts.ok) {
      expect(dts.reason).toBe('unsupported_extension');
    }

    const traversal = parseSourceAst('../secrets.ts', 'export const x = 1;');
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) {
      expect(traversal.reason).toBe('unsafe_path');
      expect(traversal.filePath).toBe('[UNSAFE_PATH]');
    }

    const absPath = parseSourceAst('/etc/passwd.js', 'export const x = 1;');
    expect(absPath.ok).toBe(false);
    if (!absPath.ok) {
      expect(absPath.reason).toBe('unsafe_path');
    }
  });

  it('reports syntax errors explicitly with sanitized diagnostics and isolates malformed files from valid neighbors', () => {
    const secretLike = 'ghp_abcdefghijklmnopqrstuvwxyz123456';
    const malformedSource = `const broken = "${secretLike}" = ;`;
    const parsedMalformed = parseSourceAst('src/broken.ts', malformedSource);

    expect(parsedMalformed.ok).toBe(false);
    if (!parsedMalformed.ok) {
      expect(parsedMalformed.reason).toBe('parse_error');
      expect(parsedMalformed.sourceFile).toBeNull();
      expect(parsedMalformed.diagnostics.length).toBeGreaterThan(0);
      expect(parsedMalformed.diagnostics[0]?.line).toBe(1);
      expect(parsedMalformed.diagnostics[0]?.message).not.toContain(secretLike);
    }

    const validSource = 'export function run(cmd: string) {\n  return eval(cmd);\n}\n';
    const validDiff = parseUnifiedDiff({
      filePath: 'src/valid.ts',
      status: 'added',
      patch: [
        '@@ -0,0 +1,3 @@',
        '+export function run(cmd: string) {',
        '+  return eval(cmd);',
        '+}',
      ].join('\n'),
    });
    const brokenDiff = parseUnifiedDiff({
      filePath: 'src/broken.ts',
      status: 'added',
      patch: '@@ -0,0 +1,1 @@\n+const x = eval(bad) ;;; )))',
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/broken.ts',
        sourceContent: 'const x = eval(bad) = ;',
        parsedDiff: brokenDiff,
        contextTruncated: false,
      },
      {
        filePath: 'src/valid.ts',
        sourceContent: validSource,
        parsedDiff: validDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.analyzedFileCount).toBe(1);
    expect(result.skippedFileCount).toBe(1);
    expect(result.fileOutcomes[0]?.status).toBe('SKIPPED_PARSE_ERROR');
    expect(result.fileOutcomes[1]?.status).toBe('ANALYZED');
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.ruleId).toBe('SEC002');
    expect(result.findings[0]?.filePath).toBe('src/valid.ts');
  });
});
