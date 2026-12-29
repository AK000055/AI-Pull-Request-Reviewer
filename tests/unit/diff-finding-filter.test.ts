import { describe, expect, it } from 'vitest';
import {
  analyzeStaticFiles,
  filterAndAnchorFindingsToDiff,
  type StaticFindingCandidate,
} from '../../src/modules/analysis/index.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';
import { buildParsedDiffSyntaxProvenance } from '../../src/utils/diff-syntax-provenance.js';

describe('Static Analysis Diff-Line Validation & Anchoring (Milestone 4)', () => {
  it('retains findings on added RIGHT lines and discards unchanged context, deleted lines, and out-of-hunk lines', () => {
    const source = [
      'export function example(a: string, b: string) {', // 1 (context)
      '  eval(a);', // 2 (unchanged context -> must be discarded!)
      '  const kept = true;', // 3 (context)
      '  eval(b);', // 4 (added -> MUST be retained!)
      '  return kept;', // 5 (context)
      '}', // 6 (outside hunk)
      'function legacy() {', // 7 (outside hunk)
      '  eval("old");', // 8 (outside hunk -> must be discarded!)
      '}', // 9
    ].join('\n');

    const patch = [
      '@@ -1,5 +1,5 @@',
      ' export function example(a: string, b: string) {',
      '   eval(a);',
      '   const kept = true;',
      '-  console.log("removed");',
      '+  eval(b);',
      '   return kept;',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/mixed.ts',
      status: 'modified',
      patch,
    });

    expect([...parsedDiff.lineMap.validRightSideLines.keys()]).toEqual([4]);
    expect([...parsedDiff.lineMap.deletedOldLines]).toEqual([4]);

    const result = analyzeStaticFiles([
      {
        filePath: 'src/mixed.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findingsBeforeDiffFilter).toBe(3);
    expect(result.findingsDiscardedByDiff).toBe(2);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.line).toBe(4);
    expect(result.findings[0]?.evidence).toContain('eval(b)');
  });

  it('discards REL001 when only a blank line is added inside an existing catch block while retaining added SQL in hunk 2', () => {
    const sqlMultiSource = [
      'const header = 1;', // 1
      'try {', // 2
      '  doFirst();', // 3
      '} catch (err) {', // 4 (context)
      '', // 5 (added blank line inside CatchClause lines 4..6 — must NOT trigger REL001!)
      '}', // 6
      'const mid = 2;', // 7
      'const res = db.query(', // 8 (context)
      '  "SELECT * FROM users " +', // 9 (context)
      '  userFilter +', // 10 (added syntax token!)
      '  " ORDER BY id"', // 11 (added syntax token!)
      ');', // 12 (context)
    ].join('\n');

    const patch = [
      '@@ -3,3 +3,4 @@',
      '   doFirst();',
      ' } catch (err) {',
      '+',
      ' }',
      '@@ -7,3 +8,5 @@',
      ' const res = db.query(',
      '   "SELECT * FROM users " +',
      '+  userFilter +',
      '+  " ORDER BY id"',
      ' );',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/multi-hunk.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/multi-hunk.ts',
        sourceContent: sqlMultiSource,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findingsBeforeDiffFilter).toBe(2);
    expect(result.findingsDiscardedByDiff).toBe(1);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.ruleId).toBe('SEC004');
    expect(result.findings[0]?.line).toBe(10); // earliest added participating syntax token in hunk 2
    expect(parsedDiff.lineMap.validRightSideLines.has(10)).toBe(true);
  });

  it('anchors multi-hunk findings deterministically when both hunks add participating syntax tokens', () => {
    const source = [
      'const header = 1;', // 1
      'try {', // 2
      '  doFirst();', // 3
      '} catch (err) {}', // 4 (added empty catch -> REL001)
      'const mid = 2;', // 5
      'const res = db.query(', // 6 (context)
      '  "SELECT * FROM users " +', // 7 (context)
      '  userFilter +', // 8 (added syntax token -> SEC004)
      '  " ORDER BY id"', // 9 (added syntax token)
      ');', // 10 (context)
    ].join('\n');

    const patch = [
      '@@ -2,3 +2,4 @@',
      ' try {',
      '   doFirst();',
      '+} catch (err) {}',
      ' const mid = 2;',
      '@@ -5,3 +6,5 @@',
      ' const res = db.query(',
      '   "SELECT * FROM users " +',
      '+  userFilter +',
      '+  " ORDER BY id"',
      ' );',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/multi-hunk-real.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/multi-hunk-real.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]?.ruleId).toBe('REL001');
    expect(result.findings[0]?.line).toBe(4);
    expect(result.findings[1]?.ruleId).toBe('SEC004');
    expect(result.findings[1]?.line).toBe(8);
    for (const f of result.findings) {
      expect(parsedDiff.lineMap.validRightSideLines.has(f.line)).toBe(true);
    }
  });

  it('never blames an unchanged catch block or unchanged TLS option just because neighboring lines changed', () => {
    const source = [
      'export async function fetchData() {', // 1
      '  const agent = new https.Agent({', // 2
      '    keepAlive: true,', // 3 (added!)
      '    rejectUnauthorized: false,', // 4 (unchanged!)
      '  });', // 5
      '  try {', // 6
      '    await callRemote(agent);', // 7 (added!)
      '  } catch (err) {}', // 8 (unchanged!)
      '}', // 9
    ].join('\n');

    const patch = [
      '@@ -1,8 +1,9 @@',
      ' export async function fetchData() {',
      '   const agent = new https.Agent({',
      '+    keepAlive: true,',
      '     rejectUnauthorized: false,',
      '   });',
      '   try {',
      '-    await callOld(agent);',
      '+    await callRemote(agent);',
      '   } catch (err) {}',
      ' }',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/narrow-anchor.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/narrow-anchor.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findingsBeforeDiffFilter).toBe(2);
    expect(result.findingsDiscardedByDiff).toBe(2);
    expect(result.findings).toHaveLength(0);
  });

  it('discards candidates whose file path or line bounds do not match the supplied DiffLineMap', () => {
    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/target.ts',
      status: 'added',
      patch: '@@ -0,0 +1,1 @@\n+eval(x);',
    });

    const candidates: StaticFindingCandidate[] = [
      {
        ruleId: 'SEC002',
        title: 'eval',
        category: 'security',
        severity: 'high',
        confidence: 'high',
        description: 'eval',
        recommendation: 'avoid',
        filePath: 'src/other.ts',
        line: 1,
        endLine: 1,
        column: 1,
        endColumn: 7,
        evidence: 'eval(x)',
        source: 'static',
      },
      {
        ruleId: 'SEC002',
        title: 'eval',
        category: 'security',
        severity: 'high',
        confidence: 'high',
        description: 'eval',
        recommendation: 'avoid',
        filePath: 'src/target.ts',
        line: 0,
        endLine: 0,
        column: 1,
        endColumn: 7,
        evidence: 'eval(x)',
        source: 'static',
      },
      {
        ruleId: 'SEC002',
        title: 'eval',
        category: 'security',
        severity: 'high',
        confidence: 'high',
        description: 'eval',
        recommendation: 'avoid',
        filePath: '../target.ts',
        line: 1,
        endLine: 1,
        column: 1,
        endColumn: 7,
        evidence: 'eval(x)',
        source: 'static',
      },
    ];

    const filtered = filterAndAnchorFindingsToDiff(candidates, parsedDiff.lineMap);
    expect(filtered.retained).toHaveLength(0);
    expect(filtered.discardedCount).toBe(3);
  });

  it('rejects candidates whose explicit provenanceSpans list is empty even if coarse line overlaps', () => {
    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/target.ts',
      status: 'added',
      patch: '@@ -0,0 +1,1 @@\n+eval(x);',
    });

    const filtered = filterAndAnchorFindingsToDiff(
      [
        {
          ruleId: 'SEC002',
          title: 'eval',
          category: 'security',
          severity: 'high',
          confidence: 'high',
          description: 'eval',
          recommendation: 'avoid',
          filePath: 'src/target.ts',
          line: 1,
          endLine: 1,
          column: 1,
          endColumn: 7,
          evidence: 'eval(x)',
          source: 'static',
          provenanceSpans: [],
        },
      ],
      parsedDiff.lineMap,
    );

    expect(filtered.retained).toHaveLength(0);
    expect(filtered.discardedCount).toBe(1);
  });
});

describe('Milestone 4.1 Syntax-Aware Diff Provenance Hardening', () => {
  it('discards REL001 when only a comment is added inside an existing empty catch block', () => {
    const source = [
      'export function save() {',
      '  try {',
      '    doWork();',
      '  } catch (err) {',
      '    // intentionally ignored previously',
      '  }',
      '}',
    ].join('\n');

    const patch = [
      '@@ -2,5 +2,6 @@',
      '   try {',
      '     doWork();',
      '   } catch (err) {',
      '+    // intentionally ignored previously',
      '   }',
      ' }',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/catch-comment.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/catch-comment.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findingsBeforeDiffFilter).toBe(1);
    expect(result.findingsDiscardedByDiff).toBe(1);
    expect(result.findings).toHaveLength(0);
  });

  it('retains REL001 when a new empty catch block is added and anchors on syntax tokens rather than comments', () => {
    const source = [
      'export function save() {',
      '  try {',
      '    doWork();',
      '  } catch (err) {',
      '    // empty',
      '  }',
      '}',
    ].join('\n');

    const patch = [
      '@@ -1,2 +1,7 @@',
      ' export function save() {',
      '+  try {',
      '+    doWork();',
      '+  } catch (err) {',
      '+    // empty',
      '+  }',
      ' }',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/new-catch.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/new-catch.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.ruleId).toBe('REL001');
    expect(result.findings[0]?.line).toBe(4);
  });

  it('discards SEC002 when only a comment is added inside an existing eval call', () => {
    const source = [
      'export function runDynamic(code: string) {',
      '  return eval(',
      '    // legacy evaluation',
      '    code',
      '  );',
      '}',
    ].join('\n');

    const patch = [
      '@@ -1,5 +1,6 @@',
      ' export function runDynamic(code: string) {',
      '   return eval(',
      '+    // legacy evaluation',
      '     code',
      '   );',
      ' }',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/eval-comment.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/eval-comment.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findingsBeforeDiffFilter).toBe(1);
    expect(result.findingsDiscardedByDiff).toBe(1);
    expect(result.findings).toHaveLength(0);
  });

  it('discards SEC004 when only a comment is added inside an existing dynamic SQL query', () => {
    const source = [
      'export function queryUser(db: { query: (sql: string) => unknown }, id: string) {',
      '  return db.query(',
      '    // keep existing query',
      '    `SELECT * FROM users WHERE id = ${id}`',
      '  );',
      '}',
    ].join('\n');

    const patch = [
      '@@ -1,5 +1,6 @@',
      ' export function queryUser(db: { query: (sql: string) => unknown }, id: string) {',
      '   return db.query(',
      '+    // keep existing query',
      '     `SELECT * FROM users WHERE id = ${id}`',
      '   );',
      ' }',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/sql-comment.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/sql-comment.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findingsBeforeDiffFilter).toBe(1);
    expect(result.findingsDiscardedByDiff).toBe(1);
    expect(result.findings).toHaveLength(0);
  });

  it('discards SEC003 when only comments or unrelated options are added to an existing child_process call', () => {
    const source = [
      "import { spawn } from 'node:child_process';",
      'export function runTool(cmd: string) {',
      "  return spawn(cmd, ['--flag'], {",
      '    // preserve shell: true',
      "    cwd: '/tmp',",
      '    shell: true,',
      '  });',
      '}',
    ].join('\n');

    const patch = [
      '@@ -2,5 +2,7 @@',
      ' export function runTool(cmd: string) {',
      "   return spawn(cmd, ['--flag'], {",
      '+    // preserve shell: true',
      "+    cwd: '/tmp',",
      '     shell: true,',
      '   });',
      ' }',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/spawn-comment.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/spawn-comment.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findingsBeforeDiffFilter).toBe(1);
    expect(result.findingsDiscardedByDiff).toBe(1);
    expect(result.findings).toHaveLength(0);
  });

  it('retains SEC004 for newly added dynamic SQL queries', () => {
    const source = [
      'export function findUser(db: { query: (sql: string) => unknown }, email: string) {',
      "  return db.query(`SELECT * FROM users WHERE email = '${email}'`);",
      '}',
    ].join('\n');

    const patch = [
      '@@ -1,2 +1,3 @@',
      ' export function findUser(db: { query: (sql: string) => unknown }, email: string) {',
      "+  return db.query(`SELECT * FROM users WHERE email = '${email}'`);",
      ' }',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/new-sql.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/new-sql.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.ruleId).toBe('SEC004');
    expect(result.findings[0]?.line).toBe(2);
  });

  it('retains SEC003 when shell: true is newly added to spawn or when dynamic exec is newly added', () => {
    const source = [
      "import { exec, spawn } from 'node:child_process';",
      'export function runTool(cmd: string, userArg: string) {',
      "  spawn(cmd, ['--mode', userArg], {",
      "    cwd: '/tmp',",
      '    shell: true,',
      '  });',
      '  exec(userArg);',
      '}',
    ].join('\n');

    const patch = [
      '@@ -2,5 +2,7 @@',
      ' export function runTool(cmd: string, userArg: string) {',
      "   spawn(cmd, ['--mode', userArg], {",
      "     cwd: '/tmp',",
      '+    shell: true,',
      '   });',
      '+  exec(userArg);',
      ' }',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/new-shell.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/new-shell.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findings).toHaveLength(2);
    expect(result.findings.map((f) => [f.ruleId, f.line])).toEqual([
      ['SEC003', 5],
      ['SEC003', 7],
    ]);
  });

  it('anchors multi-line added vulnerable code on the earliest added non-trivia syntax token', () => {
    const source = [
      'export function evaluate(userInput: string) {',
      '  return eval(',
      '    // added note must not become anchor line',
      '    userInput',
      '  );',
      '}',
    ].join('\n');

    const patch = [
      '@@ -1,5 +1,6 @@',
      ' export function evaluate(userInput: string) {',
      '   return eval(',
      '+    // added note must not become anchor line',
      "-    '1 + 1'",
      '+    userInput',
      '   );',
      ' }',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/multiline-anchor.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/multiline-anchor.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.ruleId).toBe('SEC002');
    expect(result.findings[0]?.line).toBe(4);
    expect(parsedDiff.lineMap.validRightSideLines.has(4)).toBe(true);
  });

  it('handles SEC002 same-block string variable initializers accurately across comment-only vs syntax diffs', () => {
    const baseLines = [
      'export function schedule() {',
      '  const script = "alert(1)";',
      '  // note',
      '  setTimeout(script, 100);',
      '}',
    ];

    const commentOnlyDiff = parseUnifiedDiff({
      filePath: 'src/timer-comment.ts',
      status: 'modified',
      patch: [
        '@@ -1,4 +1,5 @@',
        ' export function schedule() {',
        '   const script = "alert(1)";',
        '+  // note',
        '   setTimeout(script, 100);',
        ' }',
      ].join('\n'),
    });

    const commentOnlyResult = analyzeStaticFiles([
      {
        filePath: 'src/timer-comment.ts',
        sourceContent: baseLines.join('\n'),
        parsedDiff: commentOnlyDiff,
        contextTruncated: false,
      },
    ]);
    expect(commentOnlyResult.findingsBeforeDiffFilter).toBe(1);
    expect(commentOnlyResult.findingsDiscardedByDiff).toBe(1);
    expect(commentOnlyResult.findings).toHaveLength(0);

    const addedCallDiff = parseUnifiedDiff({
      filePath: 'src/timer-call-added.ts',
      status: 'modified',
      patch: [
        '@@ -1,4 +1,5 @@',
        ' export function schedule() {',
        '   const script = "alert(1)";',
        '   // note',
        '+  setTimeout(script, 100);',
        ' }',
      ].join('\n'),
    });

    const addedCallResult = analyzeStaticFiles([
      {
        filePath: 'src/timer-call-added.ts',
        sourceContent: baseLines.join('\n'),
        parsedDiff: addedCallDiff,
        contextTruncated: false,
      },
    ]);
    expect(addedCallResult.findings).toHaveLength(1);
    expect(addedCallResult.findings[0]?.ruleId).toBe('SEC002');
    expect(addedCallResult.findings[0]?.line).toBe(4);

    const addedInitDiff = parseUnifiedDiff({
      filePath: 'src/timer-init-added.ts',
      status: 'modified',
      patch: [
        '@@ -1,4 +1,5 @@',
        ' export function schedule() {',
        '+  const script = "alert(1)";',
        '   // note',
        '   setTimeout(script, 100);',
        ' }',
      ].join('\n'),
    });

    const addedInitResult = analyzeStaticFiles([
      {
        filePath: 'src/timer-init-added.ts',
        sourceContent: baseLines.join('\n'),
        parsedDiff: addedInitDiff,
        contextTruncated: false,
      },
    ]);
    expect(addedInitResult.findings).toHaveLength(1);
    expect(addedInitResult.findings[0]?.ruleId).toBe('SEC002');
    expect(addedInitResult.findings[0]?.line).toBe(2);
  });

  it('discards SEC002 when only an ignored second argument is added to a multiline eval call', () => {
    const source = [
      'export function runEval(code: string, extra: string) {', // 1
      '  return eval(', // 2
      '    code,', // 3
      '    extra', // 4 (added ignored 2nd arg)
      '  );', // 5
      '}', // 6
    ].join('\n');

    const patch = [
      '@@ -1,5 +1,6 @@',
      ' export function runEval(code: string, extra: string) {',
      '   return eval(',
      '     code,',
      '+    extra',
      '   );',
      ' }',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/eval-second-arg.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/eval-second-arg.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findingsBeforeDiffFilter).toBe(1);
    expect(result.findingsDiscardedByDiff).toBe(1);
    expect(result.findings).toHaveLength(0);
  });

  it('retains SEC002 when the first argument of a multiline eval call is newly added', () => {
    const source = [
      'export function runEval(newInput: string, extra: string) {', // 1
      '  return eval(', // 2
      '    newInput,', // 3 (added 1st arg)
      '    extra', // 4
      '  );', // 5
      '}', // 6
    ].join('\n');

    const patch = [
      '@@ -1,6 +1,6 @@',
      ' export function runEval(newInput: string, extra: string) {',
      '   return eval(',
      '-    oldInput,',
      '+    newInput,',
      '     extra',
      '   );',
      ' }',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/eval-first-arg.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/eval-first-arg.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.ruleId).toBe('SEC002');
    expect(result.findings[0]?.line).toBe(3);
  });

  it('discards REL001 when only the catch variable binding or type annotation changes on an existing empty catch block', () => {
    const renamedSource = [
      'export function runSafe() {', // 1
      '  try {', // 2
      '    doWork();', // 3
      '  } catch (', // 4
      '    error', // 5
      '  ) {', // 6
      '  }', // 7
      '}', // 8
    ].join('\n');

    const renamedPatch = [
      '@@ -2,7 +2,7 @@',
      '   try {',
      '     doWork();',
      '   } catch (',
      '-    err',
      '+    error',
      '   ) {',
      '   }',
      ' }',
    ].join('\n');

    const renamedDiff = parseUnifiedDiff({
      filePath: 'src/catch-rename.ts',
      status: 'modified',
      patch: renamedPatch,
    });

    const renamedResult = analyzeStaticFiles([
      {
        filePath: 'src/catch-rename.ts',
        sourceContent: renamedSource,
        parsedDiff: renamedDiff,
        contextTruncated: false,
      },
    ]);

    expect(renamedResult.findingsBeforeDiffFilter).toBe(1);
    expect(renamedResult.findingsDiscardedByDiff).toBe(1);
    expect(renamedResult.findings).toHaveLength(0);

    const typedSource = [
      'export function runTypedSafe() {', // 1
      '  try {', // 2
      '    doWork();', // 3
      '  } catch (', // 4
      '    error: unknown', // 5
      '  ) {', // 6
      '  }', // 7
      '}', // 8
    ].join('\n');

    const typedPatch = [
      '@@ -2,7 +2,7 @@',
      '   try {',
      '     doWork();',
      '   } catch (',
      '-    err',
      '+    error: unknown',
      '   ) {',
      '   }',
      ' }',
    ].join('\n');

    const typedDiff = parseUnifiedDiff({
      filePath: 'src/catch-typed.ts',
      status: 'modified',
      patch: typedPatch,
    });

    const typedResult = analyzeStaticFiles([
      {
        filePath: 'src/catch-typed.ts',
        sourceContent: typedSource,
        parsedDiff: typedDiff,
        contextTruncated: false,
      },
    ]);

    expect(typedResult.findingsBeforeDiffFilter).toBe(1);
    expect(typedResult.findingsDiscardedByDiff).toBe(1);
    expect(typedResult.findings).toHaveLength(0);
  });

  it('retains REL001 when a new empty catch block with or without binding is added', () => {
    const source = [
      'export function runAddedCatch() {', // 1
      '  try {', // 2
      '    doWork();', // 3
      '  } catch (', // 4
      '    error: unknown', // 5
      '  ) {', // 6
      '  }', // 7
      '}', // 8
    ].join('\n');

    const patch = [
      '@@ -1,2 +1,8 @@',
      ' export function runAddedCatch() {',
      '+  try {',
      '+    doWork();',
      '+  } catch (',
      '+    error: unknown',
      '+  ) {',
      '+  }',
      ' }',
    ].join('\n');

    const parsedDiff = parseUnifiedDiff({
      filePath: 'src/new-catch-binding.ts',
      status: 'modified',
      patch,
    });

    const result = analyzeStaticFiles([
      {
        filePath: 'src/new-catch-binding.ts',
        sourceContent: source,
        parsedDiff,
        contextTruncated: false,
      },
    ]);

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.ruleId).toBe('REL001');
    expect(result.findings[0]?.line).toBe(4);
    expect(result.findings[0]?.evidence).toContain('catch');
  });
});

describe('Milestone 7.1 Shared Syntax-Provenance Classification in Static Analysis', () => {
  it('distinguishes reordered unchanged eval() and SQL calls as modified_or_relocated instead of introduced', () => {
    const evalSource = [
      'export function run(userInput: string, otherInput: string) {',
      '  eval(otherInput);',
      '  eval(userInput);',
      '}',
    ].join('\n');
    const evalDiff = parseUnifiedDiff({
      filePath: 'src/reordered-eval.ts',
      status: 'modified',
      patch: [
        '@@ -1,4 +1,4 @@',
        ' export function run(userInput: string, otherInput: string) {',
        '-  eval(userInput);',
        '-  eval(otherInput);',
        '+  eval(otherInput);',
        '+  eval(userInput);',
        ' }',
      ].join('\n'),
    });
    const evalRes = analyzeStaticFiles([
      {
        filePath: 'src/reordered-eval.ts',
        sourceContent: evalSource,
        parsedDiff: evalDiff,
        contextTruncated: false,
      },
    ]);
    expect(evalRes.findings).toHaveLength(2);
    expect(evalRes.findings.map((f) => f.provenanceStatus)).toEqual([
      'modified_or_relocated',
      'modified_or_relocated',
    ]);

    const sqlSource = [
      'export function load(db: { query: (sql: string) => unknown }, a: string, b: string) {',
      '  db.query("SELECT * FROM orders WHERE id = " + b);',
      '  db.query("SELECT * FROM users WHERE id = " + a);',
      '}',
    ].join('\n');
    const sqlDiff = parseUnifiedDiff({
      filePath: 'src/reordered-sql.ts',
      status: 'modified',
      patch: [
        '@@ -1,4 +1,4 @@',
        ' export function load(db: { query: (sql: string) => unknown }, a: string, b: string) {',
        '-  db.query("SELECT * FROM users WHERE id = " + a);',
        '-  db.query("SELECT * FROM orders WHERE id = " + b);',
        '+  db.query("SELECT * FROM orders WHERE id = " + b);',
        '+  db.query("SELECT * FROM users WHERE id = " + a);',
        ' }',
      ].join('\n'),
    });
    const sqlRes = analyzeStaticFiles([
      {
        filePath: 'src/reordered-sql.ts',
        sourceContent: sqlSource,
        parsedDiff: sqlDiff,
        contextTruncated: false,
      },
    ]);
    expect(sqlRes.findings).toHaveLength(2);
    expect(sqlRes.findings.map((f) => f.provenanceStatus)).toEqual([
      'modified_or_relocated',
      'modified_or_relocated',
    ]);
  });

  it('separates moved unchanged eval() from an independent newly introduced sink in the same file', () => {
    const source = [
      'export function run(oldInput: string, freshInput: string, other: string) {',
      '  eval(other);',
      '  eval(oldInput);',
      '  eval(freshInput);',
      '}',
    ].join('\n');
    const diff = parseUnifiedDiff({
      filePath: 'src/moved-plus-new.ts',
      status: 'modified',
      patch: [
        '@@ -1,4 +1,5 @@',
        ' export function run(oldInput: string, freshInput: string, other: string) {',
        '-  eval(oldInput);',
        '-  eval(other);',
        '+  eval(other);',
        '+  eval(oldInput);',
        '+  eval(freshInput);',
        ' }',
      ].join('\n'),
    });
    const res = analyzeStaticFiles([
      {
        filePath: 'src/moved-plus-new.ts',
        sourceContent: source,
        parsedDiff: diff,
        contextTruncated: false,
      },
    ]);
    expect(res.findings.map((f) => [f.line, f.provenanceStatus])).toEqual([
      [2, 'modified_or_relocated'],
      [3, 'modified_or_relocated'],
      [4, 'introduced'],
    ]);
  });

  it('marks duplicate/ambiguous alignments and missing diffProvenance as uncertain (never introduced)', () => {
    const dupSource = ['export function run(a: string) {', '  eval(a);', '  eval(a);', '}'].join(
      '\n',
    );
    const dupDiff = parseUnifiedDiff({
      filePath: 'src/dup-eval.ts',
      status: 'modified',
      patch: [
        '@@ -1,3 +1,4 @@',
        ' export function run(a: string) {',
        '-  eval(a);',
        '+  eval(a);',
        '+  eval(a);',
        ' }',
      ].join('\n'),
    });
    const dupRes = analyzeStaticFiles([
      {
        filePath: 'src/dup-eval.ts',
        sourceContent: dupSource,
        parsedDiff: dupDiff,
        contextTruncated: false,
      },
    ]);
    expect(dupRes.findings).toHaveLength(2);
    expect(dupRes.findings.map((f) => f.provenanceStatus)).toEqual(['uncertain', 'uncertain']);

    // Direct filterAndAnchorFindingsToDiff without diffProvenance never claims 'introduced'
    const fallbackFiltered = filterAndAnchorFindingsToDiff(
      [
        {
          ruleId: 'SEC002',
          title: 'eval',
          category: 'security',
          severity: 'high',
          confidence: 'high',
          description: 'eval',
          recommendation: 'avoid',
          filePath: 'src/dup-eval.ts',
          line: 2,
          endLine: 2,
          column: 3,
          endColumn: 9,
          evidence: 'eval(a)',
          source: 'static',
        },
      ],
      dupDiff.lineMap,
    );
    expect(fallbackFiltered.retained).toHaveLength(1);
    expect(fallbackFiltered.retained[0]?.provenanceStatus).toBe('uncertain');
  });

  it('classifies modified expressions, pure LHS renames, unchanged context, budget exhaustion, and malformed diffs conservatively (M7.1.1)', () => {
    // 1. Modified expression (new argument) -> introduced
    const modExprDiff = parseUnifiedDiff({
      filePath: 'src/mod-expr.ts',
      status: 'modified',
      patch: [
        '@@ -1,3 +1,3 @@',
        ' export function run(oldArg: string, newArg: string) {',
        '-  eval(oldArg);',
        '+  eval(newArg);',
        ' }',
      ].join('\n'),
    });
    const modExprRes = analyzeStaticFiles([
      {
        filePath: 'src/mod-expr.ts',
        sourceContent: 'export function run(oldArg: string, newArg: string) {\n  eval(newArg);\n}',
        parsedDiff: modExprDiff,
        contextTruncated: false,
      },
    ]);
    expect(modExprRes.findings).toHaveLength(1);
    expect(modExprRes.findings[0]?.provenanceStatus).toBe('introduced');

    // 2. Unchanged sibling statement & context line never produce findings; pure LHS rename keeps eval()
    const siblingSource = [
      'export function check(a: string, b: string) {',
      '  eval(a);', // unchanged context
      '  const renamed = eval(b);', // only LHS identifier changed
      '  return renamed;',
      '}',
    ].join('\n');
    const siblingDiff = parseUnifiedDiff({
      filePath: 'src/sibling.ts',
      status: 'modified',
      patch: [
        '@@ -1,5 +1,5 @@',
        ' export function check(a: string, b: string) {',
        '   eval(a);',
        '-  const oldName = eval(b);',
        '+  const renamed = eval(b);',
        '   return renamed;',
        ' }',
      ].join('\n'),
    });
    const siblingRes = analyzeStaticFiles([
      {
        filePath: 'src/sibling.ts',
        sourceContent: siblingSource,
        parsedDiff: siblingDiff,
        contextTruncated: false,
      },
    ]);
    // Context eval(a) on line 2 is discarded. On line 3, eval(b) tokens matched deleted line 3,
    // so static analysis classifies the pure LHS rename as `modified_or_relocated` (never `introduced`).
    expect(siblingRes.findings).toHaveLength(1);
    expect(siblingRes.findings[0]?.line).toBe(3);
    expect(siblingRes.findings[0]?.provenanceStatus).toBe('modified_or_relocated');

    // 3. Multiple identical fragments (2 -> 3 copies) -> all uncertain
    const multiDupDiff = parseUnifiedDiff({
      filePath: 'src/multi-dup.ts',
      status: 'modified',
      patch: [
        '@@ -1,4 +1,5 @@',
        ' export function multi(x: string) {',
        '-  eval(x);',
        '-  eval(x);',
        '+  eval(x);',
        '+  eval(x);',
        '+  eval(x);',
        ' }',
      ].join('\n'),
    });
    const multiDupRes = analyzeStaticFiles([
      {
        filePath: 'src/multi-dup.ts',
        sourceContent: 'export function multi(x: string) {\n  eval(x);\n  eval(x);\n  eval(x);\n}',
        parsedDiff: multiDupDiff,
        contextTruncated: false,
      },
    ]);
    expect(multiDupRes.findings).toHaveLength(3);
    expect(multiDupRes.findings.every((f) => f.provenanceStatus === 'uncertain')).toBe(true);

    // 4. Budget exhaustion -> fail conservatively as uncertain (never promoted to introduced)
    const bigDel = Array.from({ length: 40 }, (_, i) => `-  eval(old_${String(i)});`);
    const bigAdd = Array.from({ length: 40 }, (_, i) => `+  eval(new_${String(i)});`);
    const bigDiff = parseUnifiedDiff({
      filePath: 'src/big-budget.ts',
      status: 'modified',
      patch: [`@@ -1,40 +1,40 @@`, ...bigDel, ...bigAdd].join('\n'),
    });
    const exhaustedProv = buildParsedDiffSyntaxProvenance(bigDiff, {
      maxOperationsPerGroup: 10,
      maxFileOperations: 10,
      maxDpCells: 1,
      maxEditDistance: 1,
    });
    expect(exhaustedProv.stats.fallbackBudgetExceeded).toBe(true);
    const exhaustedFiltered = filterAndAnchorFindingsToDiff(
      [
        {
          ruleId: 'SEC002',
          title: 'eval',
          category: 'security',
          severity: 'high',
          confidence: 'high',
          description: 'eval',
          recommendation: 'avoid',
          filePath: 'src/big-budget.ts',
          line: 1,
          endLine: 1,
          column: 3,
          endColumn: 14,
          evidence: 'eval(new_0)',
          source: 'static',
        },
      ],
      bigDiff.lineMap,
      exhaustedProv,
    );
    expect(exhaustedFiltered.retained[0]?.provenanceStatus).toBe('uncertain');

    // 5. Malformed diff hunk -> buildParsedDiffSyntaxProvenance fails conservatively; rule-engine skips
    const malformedDiff = parseUnifiedDiff({
      filePath: 'src/malformed.ts',
      status: 'modified',
      patch: '@@ -1,0 +1,1 @@\n+eval(a);\n+eval(b);\n+eval(c);',
    });
    expect(malformedDiff.parseStatus).toBe('malformed');
    const malformedProv = buildParsedDiffSyntaxProvenance(malformedDiff);
    expect(malformedProv.ambiguousLines.size).toBeGreaterThan(0);
    expect(malformedProv.introducedSpansByLine.size).toBe(0);
    const malformedAnalysis = analyzeStaticFiles([
      {
        filePath: 'src/malformed.ts',
        sourceContent: 'eval(a);\neval(b);\neval(c);',
        parsedDiff: malformedDiff,
        contextTruncated: false,
      },
    ]);
    expect(malformedAnalysis.findings).toHaveLength(0);
    expect(malformedAnalysis.fileOutcomes[0]?.status).toBe('SKIPPED_DIFF_MISMATCH');
  });
});
