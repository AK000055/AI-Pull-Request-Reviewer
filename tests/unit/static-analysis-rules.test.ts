import { describe, expect, it } from 'vitest';
import {
  analyzeStaticFiles,
  getStaticRuleById,
  parseSourceAst,
  type StaticAnalysisFinding,
  type StaticRuleId,
} from '../../src/modules/analysis/index.js';
import { parseUnifiedDiff } from '../../src/modules/reviews/diff-parser.js';

function runSingleRuleOnAddedCode(
  ruleId: StaticRuleId,
  filePath: string,
  code: string,
): ReadonlyArray<StaticAnalysisFinding> {
  const lines = code.split('\n');
  const patch = [`@@ -0,0 +1,${String(lines.length)} @@`, ...lines.map((line) => `+${line}`)].join(
    '\n',
  );
  const parsedDiff = parseUnifiedDiff({ filePath, status: 'added', patch });
  const result = analyzeStaticFiles(
    [
      {
        filePath,
        sourceContent: code,
        parsedDiff,
        contextTruncated: false,
      },
    ],
    { ruleIds: [ruleId] },
  );
  return result.findings;
}

describe('Tier-1 Static Analysis Rules SEC001–SEC006 & REL001–REL002 (Milestone 4)', () => {
  it('registers all 8 Tier-1 rules cleanly with explicit metadata', () => {
    for (const ruleId of [
      'SEC001',
      'SEC002',
      'SEC003',
      'SEC004',
      'SEC005',
      'SEC006',
      'REL001',
      'REL002',
    ] as const) {
      const rule = getStaticRuleById(ruleId);
      expect(rule.ruleId).toBe(ruleId);
      expect(rule.title.length).toBeGreaterThan(5);
      expect(rule.recommendation.length).toBeGreaterThan(10);
    }
  });

  describe('SEC001 — Hardcoded structured credentials and private keys', () => {
    it('detects GitHub, GitHub PAT, AWS, PEM, Stripe live, and Google API keys while redacting evidence', () => {
      const ghClassicSecret = 'ghp_1234567890abcdef1234567890abcdef1234';
      const ghPatSecret = 'github_pat_11ABCDEF0123456789_abcdefghijklmnop';
      const awsSecret = 'AKIAIOSFODNN7EXAMPLE';
      const stripeSecret = 'sk_live_51AbCdEfGhIjKlMnOpQrStUvWx';
      const restrictedSecret = 'rk_live_98ZyXwVuTsRqPoNmLkJiHgFe';
      const googleSecret = 'AIzaSyDummyGoogleApiKey1234567890abcd';
      const secrets = [
        ghClassicSecret,
        ghPatSecret,
        awsSecret,
        stripeSecret,
        restrictedSecret,
        googleSecret,
      ];
      const pem =
        '-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEAkeymaterial\\n-----END RSA PRIVATE KEY-----';

      const code = [
        `export const ghClassic = "${ghClassicSecret}";`,
        `export const ghPat = \`${ghPatSecret}\`;`,
        `const cfg = { aws: "${awsSecret}", stripe: "${stripeSecret}", restricted: "${restrictedSecret}" };`,
        `export const googleKey = "${googleSecret}";`,
        `export const signingKey = "${pem}";`,
      ].join('\n');

      const findings = runSingleRuleOnAddedCode('SEC001', 'src/secrets.ts', code);
      expect(findings).toHaveLength(7);

      for (const f of findings) {
        expect(f.severity).toBe('critical');
        expect(f.confidence).toBe('high');
        expect(f.source).toBe('static');
        for (const s of secrets) {
          expect(f.evidence).not.toContain(s);
          expect(f.fingerprint).not.toContain(s);
        }
        expect(f.evidence).not.toContain('MIIEowIBAAKCAQEA');
      }
      expect(findings[0]?.evidence).toBe('ghClassic = "[REDACTED_SECRET]"');
    });

    it('ignores comments, documentation strings mentioning token prefixes, and type annotations', () => {
      const benign = [
        '// Example token format: ghp_1234567890abcdef1234567890abcdef1234',
        '/* -----BEGIN PRIVATE KEY----- sample doc */',
        'export const docHint = "Never commit tokens starting with ghp_ or AKIA or github_pat_ prefixes";',
        'export const tokenEnvVarName = "GITHUB_TOKEN";',
        'export const publicStripeKey = "pk_live_51AbCdEfGhIjKlMnOpQrStUvWx";',
        'type CertHint = "-----BEGIN CERTIFICATE-----";',
      ].join('\n');

      expect(runSingleRuleOnAddedCode('SEC001', 'src/docs.ts', benign)).toHaveLength(0);
    });
  });

  describe('SEC002 — Direct dynamic execution', () => {
    it('detects eval, new Function, Function(), string timers, and vm.runIn* including aliases', () => {
      const code = [
        'import * as sandbox from "node:vm";',
        'import { runInThisContext as execInVm } from "vm";',
        'export function run(input: string) {',
        '  eval(input);',
        '  const fn = new Function("a", "return a + " + input);',
        '  const fn2 = Function("return 1")();',
        '  setTimeout("console.log(1)", 100);',
        '  setInterval(`tick(${input})`, 200);',
        '  sandbox.runInNewContext(input);',
        '  execInVm(input);',
        '  require("node:vm").runInContext(input, {});',
        '  return [fn, fn2];',
        '}',
      ].join('\n');

      const findings = runSingleRuleOnAddedCode('SEC002', 'src/dyn.ts', code);
      expect(findings).toHaveLength(8);
      expect(findings.map((f) => f.line)).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
    });

    it('ignores comments, code-like strings, and function callback timers', () => {
      const benign = [
        '// eval("bad()"); new Function("a", "b");',
        'export const tutorial = "Avoid eval(x) and vm.runInNewContext(code)";',
        'function tick() { return 1; }',
        'setTimeout(() => tick(), 50);',
        'setTimeout(function() { tick(); }, 50);',
        'setInterval(tick, 1000);',
        'setTimeout(makeCallback(), 10);',
      ].join('\n');

      expect(runSingleRuleOnAddedCode('SEC002', 'src/timers.ts', benign)).toHaveLength(0);
    });

    it('detects setTimeout/setInterval with same-block string initializers while ignoring function callback variables', () => {
      const code = [
        'export function timers(x: string) {',
        '  const script = "alert(1)";',
        '  setTimeout(script, 100);',
        '  const dyn = `run(${x})`;',
        '  setInterval(dyn, 50);',
        '  const fn = () => 1;',
        '  setTimeout(fn, 100);',
        '  let reassigned: string | (() => void) = "a()";',
        '  reassigned = () => undefined;',
        '  setTimeout(reassigned, 100);',
        '}',
      ].join('\n');

      const findings = runSingleRuleOnAddedCode('SEC002', 'src/timer-vars.ts', code);
      expect(findings).toHaveLength(2);
      expect(findings.map((f) => f.line)).toEqual([3, 5]);
    });
  });

  describe('SEC003 — Direct shell-invoking child_process sinks', () => {
    it('detects ESM named/namespace, aliased, and CommonJS require dynamic shell invocations', () => {
      const code = [
        'import { exec as runShell, execSync, spawn } from "node:child_process";',
        'import * as cp from "child_process";',
        'const { execFileSync, spawnSync } = require("child_process");',
        'export function executeCommands(branch: string, cmd: string) {',
        '  runShell(`git log ${branch}`);',
        '  execSync("ls " + branch);',
        '  cp.exec(cmd);',
        '  spawn("git", ["log", branch], { shell: true });',
        '  spawnSync(cmd, { shell: true });',
        '  execFileSync("convert", [branch], { shell: true });',
        '  require("node:child_process").execSync(cmd);',
        '}',
      ].join('\n');

      const findings = runSingleRuleOnAddedCode('SEC003', 'src/shell.ts', code);
      expect(findings).toHaveLength(7);
      expect(findings.map((f) => f.line)).toEqual([5, 6, 7, 8, 9, 10, 11]);
    });

    it('ignores unrelated exec functions, static literals, and non-shell spawn/execFile calls', () => {
      const benign = [
        'import { exec, spawn, execFile } from "node:child_process";',
        'function localHelper(cmd: string) { return cmd; }',
        'const re = /abc/g;',
        'export function safeOps(ref: string, input: string) {',
        '  re.exec(input);',
        '  localHelper(input);',
        '  exec("npm --version");',
        '  spawn("git", ["log", ref], { shell: false });',
        '  execFile("convert", [ref]);',
        '}',
      ].join('\n');

      expect(runSingleRuleOnAddedCode('SEC003', 'src/safe-shell.ts', benign)).toHaveLength(0);
    });
  });

  describe('SEC004 — SQL interpolation/concatenation in database sinks', () => {
    it('detects dynamic SQL templates, concatenations, single-hop variables, options objects, and untrusted tags in sinks', () => {
      const code = [
        'export async function badQueries(db: any, prisma: any, id: string, customTag: any) {',
        '  await db.query(`SELECT * FROM users WHERE id = ${id}`);',
        '  await db.execute("DELETE FROM sessions WHERE user_id = " + id);',
        '  const sql = "UPDATE accounts SET role = \'admin\' WHERE id = " + id;',
        '  await db.query(sql);',
        '  await prisma.$queryRawUnsafe(`SELECT * FROM items WHERE owner = ${id}`);',
        '  await prisma.$executeRawUnsafe(sql);',
        '  await db.query({ text: `SELECT name FROM users WHERE id = ${id}`, values: [] });',
        '  await db.query(customTag`SELECT * FROM users WHERE id = ${id}`);',
        '}',
      ].join('\n');

      const findings = runSingleRuleOnAddedCode('SEC004', 'src/sql.ts', code);
      expect(findings).toHaveLength(7);
      expect(findings.map((f) => f.line)).toEqual([2, 3, 5, 6, 7, 8, 9]);
    });

    it('preserves safe Prisma.sql tagged templates, bound parameters, and non-SQL query calls', () => {
      const benign = [
        'export async function safeQueries(db: any, prisma: any, Prisma: any, searchClient: any, id: string) {',
        '  await prisma.$queryRaw(Prisma.sql`SELECT * FROM users WHERE id = ${id}`);',
        '  await db.query(Prisma.sql`DELETE FROM sessions WHERE id = ${id}`);',
        '  await db.query("SELECT * FROM users WHERE id = ?", [id]);',
        '  await db.execute("UPDATE users SET active = $1 WHERE id = $2", [true, id]);',
        '  await searchClient.query(`title:${id} status:open`);',
        '  const exampleOnly = `SELECT * FROM users WHERE id = ${id}`;',
        '  return exampleOnly;',
        '}',
      ].join('\n');

      expect(runSingleRuleOnAddedCode('SEC004', 'src/safe-sql.ts', benign)).toHaveLength(0);
    });
  });

  describe('SEC005 — Direct DOM/HTML injection sinks', () => {
    it('detects dangerouslySetInnerHTML in TSX, innerHTML/outerHTML writes, and document.write()', () => {
      const code = [
        'export function UnsafeWidget({ html }: { html: string }) {',
        '  const box = document.getElementById("app")!;',
        '  box.innerHTML = html;',
        '  box.outerHTML = "<div>" + html + "</div>";',
        '  box["innerHTML"] += "<span>" + html + "</span>";',
        '  document.write(`<p>${html}</p>`);',
        '  return <div dangerouslySetInnerHTML={{ __html: html }} />;',
        '}',
      ].join('\n');

      const findings = runSingleRuleOnAddedCode('SEC005', 'src/widget.tsx', code);
      expect(findings).toHaveLength(5);
      expect(findings.map((f) => f.line)).toEqual([3, 4, 5, 6, 7]);
    });

    it('ignores harmless strings, comments, property reads, empty resets, and textContent', () => {
      const benign = [
        '// Never do el.innerHTML = data or dangerouslySetInnerHTML',
        'export function SafeWidget({ text }: { text: string }) {',
        '  const docNote = "el.innerHTML = x; document.write(x);";',
        '  const box = document.getElementById("app")!;',
        '  const prev = box.innerHTML;',
        '  box.innerHTML = "";',
        '  box.textContent = text;',
        '  return <div>{docNote}{prev}{text}</div>;',
        '}',
      ].join('\n');

      expect(runSingleRuleOnAddedCode('SEC005', 'src/safe-widget.tsx', benign)).toHaveLength(0);
    });
  });

  describe('SEC006 — Weak or risky cryptographic configuration', () => {
    it('detects MD5/SHA-1 createHash, createCipher, rejectUnauthorized: false, and secret-named Math.random()', () => {
      const code = [
        'import crypto, { createHash as hashFn } from "node:crypto";',
        'export function weakCrypto(key: string) {',
        '  const a = crypto.createHash("md5");',
        '  const b = hashFn("sha1");',
        '  const c = crypto.createCipher("aes192", key);',
        '  const tls = { rejectUnauthorized: false };',
        '  const authToken = Math.random().toString(36).slice(2);',
        '  const cfg = { csrfNonce: Math.floor(Math.random() * 100000) };',
        '  let apiSecret = "";',
        '  apiSecret = String(Math.random());',
        '  return { a, b, c, tls, authToken, cfg, apiSecret };',
        '}',
      ].join('\n');

      const findings = runSingleRuleOnAddedCode('SEC006', 'src/crypto.ts', code);
      expect(findings).toHaveLength(7);
      expect(findings.map((f) => f.line)).toEqual([3, 4, 5, 6, 7, 8, 10]);
    });

    it('ignores SHA-256, createCipheriv, strict TLS verification, type literals, and ordinary Math.random()', () => {
      const benign = [
        'import crypto from "node:crypto";',
        'type LegacyAlgo = "md5" | "sha1";',
        'export function safeCrypto(key: Buffer, iv: Buffer): LegacyAlgo {',
        '  const digest = crypto.createHash("sha256").update("ok").digest("hex");',
        '  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);',
        '  const tls = { rejectUnauthorized: true };',
        '  const jitterDelayMs = Math.floor(Math.random() * 500);',
        '  const hotspotScore = Math.random();',
        '  void digest; void cipher; void tls; void jitterDelayMs; void hotspotScore;',
        '  return "md5";',
        '}',
      ].join('\n');

      expect(runSingleRuleOnAddedCode('SEC006', 'src/safe-crypto.ts', benign)).toHaveLength(0);
    });
  });

  describe('REL001 — Empty catch blocks', () => {
    it('flags empty catch blocks including comment-only and semicolon-only catch bodies', () => {
      const code = [
        'export function runRisky() {',
        '  try { a(); } catch {}',
        '  try { b(); } catch (err) { /* ignore silently */ }',
        '  try { c(); } catch (err) { ; }',
        '}',
      ].join('\n');

      const findings = runSingleRuleOnAddedCode('REL001', 'src/catch.js', code);
      expect(findings).toHaveLength(3);
      expect(findings.map((f) => f.line)).toEqual([2, 3, 4]);
    });

    it('ignores catch blocks with logging, recovery statements, or rethrows', () => {
      const benign = [
        'export function runSafe(log: (e: unknown) => void) {',
        '  try { a(); } catch (e) { log(e); }',
        '  try { b(); } catch (e) { throw e; }',
        '  try { c(); } catch { return null; }',
        '  // catch (err) {}',
        '}',
      ].join('\n');

      expect(runSingleRuleOnAddedCode('REL001', 'src/safe-catch.js', benign)).toHaveLength(0);
    });
  });

  describe('REL002 — Suspicious condition expressions and NaN equality', () => {
    it('detects assignment inside if/while/do/ternary conditions and equality checks against NaN', () => {
      const code = [
        'export function bugs(a: any, b: number) {',
        '  if (a = b) { return 1; }',
        '  while (a = nextItem()) { consume(a); }',
        '  const pick = (a = 2) ? "x" : "y";',
        '  if (b === NaN) { return 2; }',
        '  if (NaN !== b) { return 3; }',
        '  return pick || (b == Number.NaN);',
        '}',
      ].join('\n');

      const findings = runSingleRuleOnAddedCode('REL002', 'src/cond.js', code);
      expect(findings).toHaveLength(6);
      expect(findings.map((f) => f.line)).toEqual([2, 3, 4, 5, 6, 7]);
    });

    it('ignores normal comparisons, intentional match-assignment loops with !== null, and Number.isNaN', () => {
      const benign = [
        'export function ok(a: number, b: number, re: RegExp, input: string) {',
        '  let x = 0;',
        '  if (a === b) { x = 1; }',
        '  let match: RegExpExecArray | null;',
        '  while ((match = re.exec(input)) !== null) {',
        '    x += match[0].length;',
        '  }',
        '  if (Number.isNaN(b)) { return -1; }',
        '  const txt = "if (a = b) and x === NaN";',
        '  return txt.length + x;',
        '}',
      ].join('\n');

      expect(runSingleRuleOnAddedCode('REL002', 'src/safe-cond.ts', benign)).toHaveLength(0);
    });
  });

  it('supports running an individual rule directly via StaticAnalysisRule.analyze', () => {
    const ast = parseSourceAst('src/direct.js', 'eval(x);');
    expect(ast.ok).toBe(true);
    if (ast.ok) {
      const rule = getStaticRuleById('SEC002');
      const rawMatches = rule.analyze({
        filePath: ast.filePath,
        sourceFile: ast.sourceFile,
        language: ast.language,
      });
      expect(rawMatches).toHaveLength(1);
      expect(rawMatches[0]?.ruleId).toBe('SEC002');
    }
  });

  it('records participating non-trivia provenanceSpans and excludes comments, empty statements, and unrelated options', () => {
    const code = [
      "import { spawn } from 'node:child_process';", // 1
      'export function check(cmd: string) {', // 2
      '  spawn(cmd, [], {', // 3
      '    // comment inside spawn options', // 4
      "    cwd: '/tmp',", // 5 (unrelated option)
      '    shell: true,', // 6 (participating shell option)
      '  });', // 7
      '  try {', // 8
      '    doWork();', // 9
      '  } catch (err) {', // 10
      '    // comment inside empty catch', // 11
      '    ;', // 12 (EmptyStatement inside catch)
      '  }', // 13
      '  const sessionToken = {', // 14
      '    // comment before Math.random', // 15
      '    value: Math.random(),', // 16
      '  };', // 17
      '  return sessionToken;', // 18
      '}', // 19
    ].join('\n');

    const ast = parseSourceAst('src/provenance.ts', code);
    expect(ast.ok).toBe(true);
    if (!ast.ok) return;

    const sec003 = getStaticRuleById('SEC003').analyze({
      filePath: ast.filePath,
      sourceFile: ast.sourceFile,
      language: ast.language,
    });
    expect(sec003).toHaveLength(1);
    const sec003Lines = new Set((sec003[0]?.provenanceSpans ?? []).map((s) => s.line));
    expect(sec003Lines.has(3)).toBe(true);
    expect(sec003Lines.has(4)).toBe(false);
    expect(sec003Lines.has(5)).toBe(false);
    expect(sec003Lines.has(6)).toBe(true);

    const rel001 = getStaticRuleById('REL001').analyze({
      filePath: ast.filePath,
      sourceFile: ast.sourceFile,
      language: ast.language,
    });
    expect(rel001).toHaveLength(1);
    const rel001Lines = new Set((rel001[0]?.provenanceSpans ?? []).map((s) => s.line));
    expect(rel001Lines.has(10)).toBe(true);
    expect(rel001Lines.has(11)).toBe(false);
    expect(rel001Lines.has(12)).toBe(false);
    expect(rel001Lines.has(13)).toBe(true);

    const sec006 = getStaticRuleById('SEC006').analyze({
      filePath: ast.filePath,
      sourceFile: ast.sourceFile,
      language: ast.language,
    });
    expect(sec006).toHaveLength(1);
    const sec006Lines = new Set((sec006[0]?.provenanceSpans ?? []).map((s) => s.line));
    expect(sec006Lines.has(14)).toBe(true);
    expect(sec006Lines.has(15)).toBe(false);
    expect(sec006Lines.has(16)).toBe(true);
  });

  it('restricts SEC002 direct eval provenance to callee + first argument while preserving multi-arg Function constructor and narrowing REL001 catch provenance', () => {
    const code = [
      'export function checkDetails(a: string, b: string) {', // 1
      '  eval(', // 2 (callee)
      '    a,', // 3 (first arg)
      '    b', // 4 (ignored second arg — must be excluded)
      '  );', // 5
      '  new Function(', // 6 (callee)
      "    'x',", // 7 (first constructor param — preserved)
      '    b', // 8 (body param — preserved)
      '  );', // 9
      '  try {', // 10
      '    doWork();', // 11
      '  } catch (', // 12 (catch keyword)
      '    err: unknown', // 13 (binding identifier & type annotation — excluded)
      '  ) {', // 14 (open brace delimiter)
      '    // comment inside empty catch', // 15 (excluded)
      '    ;', // 16 (empty statement — excluded)
      '  }', // 17 (close brace delimiter)
      '}', // 18
    ].join('\n');

    const ast = parseSourceAst('src/m411-provenance.ts', code);
    expect(ast.ok).toBe(true);
    if (!ast.ok) return;

    const sec002 = getStaticRuleById('SEC002').analyze({
      filePath: ast.filePath,
      sourceFile: ast.sourceFile,
      language: ast.language,
    });
    expect(sec002).toHaveLength(2);

    const evalLines = new Set((sec002[0]?.provenanceSpans ?? []).map((s) => s.line));
    expect(evalLines.has(2)).toBe(true);
    expect(evalLines.has(3)).toBe(true);
    expect(evalLines.has(4)).toBe(false);

    const fnLines = new Set((sec002[1]?.provenanceSpans ?? []).map((s) => s.line));
    expect(fnLines.has(6)).toBe(true);
    expect(fnLines.has(7)).toBe(true);
    expect(fnLines.has(8)).toBe(true);

    const rel001 = getStaticRuleById('REL001').analyze({
      filePath: ast.filePath,
      sourceFile: ast.sourceFile,
      language: ast.language,
    });
    expect(rel001).toHaveLength(1);
    const rel001Lines = new Set((rel001[0]?.provenanceSpans ?? []).map((s) => s.line));
    expect(rel001Lines.has(12)).toBe(true);
    expect(rel001Lines.has(13)).toBe(false);
    expect(rel001Lines.has(14)).toBe(true);
    expect(rel001Lines.has(15)).toBe(false);
    expect(rel001Lines.has(16)).toBe(false);
    expect(rel001Lines.has(17)).toBe(true);
  });
});
