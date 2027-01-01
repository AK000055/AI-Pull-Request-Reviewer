import { redactSecretsInText } from '../modules/analysis/evidence-sanitizer.js';
import type { FindingSeverity } from '../modules/analysis/analysis.types.js';
import type { HookOperationResult, LocalScanResult, LocalSkippedFile } from './cli.types.js';

const ANSI = {
  reset: '\u001b[0m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  red: '\u001b[31m',
  yellow: '\u001b[33m',
  cyan: '\u001b[36m',
  green: '\u001b[32m',
  magenta: '\u001b[35m',
} as const;

export interface FormatTextOptions {
  noColor?: boolean;
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
}

/**
 * Determines whether ANSI color escape sequences should be emitted for the current terminal.
 */
export function shouldUseAnsiColor(options: FormatTextOptions = {}): boolean {
  if (options.noColor) {
    return false;
  }
  const env = options.env ?? process.env;
  if (env['NO_COLOR'] !== undefined && env['NO_COLOR'] !== '') {
    return false;
  }
  if (env['TERM'] === 'dumb') {
    return false;
  }
  if (env['FORCE_COLOR'] !== undefined && env['FORCE_COLOR'] !== '' && env['FORCE_COLOR'] !== '0') {
    return true;
  }
  return options.isTTY ?? process.stdout.isTTY;
}

function colorize(text: string, code: string, enabled: boolean): string {
  return enabled ? `${code}${text}${ANSI.reset}` : text;
}

function colorForSeverity(severity: FindingSeverity): string {
  switch (severity) {
    case 'critical':
      return `${ANSI.bold}${ANSI.red}`;
    case 'high':
      return ANSI.red;
    case 'medium':
      return ANSI.yellow;
    case 'low':
      return ANSI.cyan;
  }
}

function formatCodeFence(content: string): string {
  let maxRun = 0;
  let current = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '`') {
      current += 1;
      if (current > maxRun) {
        maxRun = current;
      }
    } else {
      current = 0;
    }
  }
  return '`'.repeat(Math.max(3, maxRun + 1));
}

function summarizeSkipReasons(skippedFiles: ReadonlyArray<LocalSkippedFile>): string[] {
  const counts = new Map<string, number>();
  for (const item of skippedFiles) {
    counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : 1))
    .map(([reason, count]) => `${reason}: ${String(count)}`);
}

const DIVIDER = '--------------------------------------------';

/**
 * Formats a local repository scan result for human-readable terminal display.
 */
export function formatScanResultAsText(
  result: LocalScanResult,
  options: FormatTextOptions = {},
): string {
  const useColor = shouldUseAnsiColor(options);
  const lines: string[] = [];

  lines.push(colorize('AI PULL REQUEST REVIEWER', `${ANSI.bold}${ANSI.cyan}`, useColor));
  lines.push(colorize('Local Repository Scanner (Offline Static Analysis)', ANSI.dim, useColor));
  lines.push('');
  lines.push(`Repository: ${result.repository.name}`);
  lines.push(`Branch:     ${result.repository.branch ?? 'unknown'}`);
  lines.push('');
  lines.push(`Files discovered:   ${String(result.summary.filesDiscovered)}`);
  lines.push(`Files analyzed:     ${String(result.summary.filesAnalyzed)}`);
  lines.push(`Files/dirs skipped: ${String(result.summary.filesSkipped)}`);
  lines.push(`Syntax diagnostics: ${String(result.summary.syntaxDiagnostics)}`);
  lines.push('');
  lines.push(`Potential issues:   ${String(result.summary.totalFindings)}`);
  lines.push('');
  lines.push(
    `${colorize('CRITICAL:', `${ANSI.bold}${ANSI.red}`, useColor)} ${String(result.summary.bySeverity.critical)}`,
  );
  lines.push(
    `${colorize('HIGH:', ANSI.red, useColor)}     ${String(result.summary.bySeverity.high)}`,
  );
  lines.push(
    `${colorize('MEDIUM:', ANSI.yellow, useColor)}   ${String(result.summary.bySeverity.medium)}`,
  );
  lines.push(
    `${colorize('LOW:', ANSI.cyan, useColor)}      ${String(result.summary.bySeverity.low)}`,
  );

  if (result.skippedFiles.length > 0) {
    lines.push('');
    lines.push(
      colorize(
        `Skip summary: ${summarizeSkipReasons(result.skippedFiles).join(', ')}`,
        ANSI.dim,
        useColor,
      ),
    );
  }

  if (result.syntaxDiagnostics.length > 0) {
    lines.push('');
    lines.push(DIVIDER);
    lines.push(colorize('SYNTAX DIAGNOSTICS', `${ANSI.bold}${ANSI.magenta}`, useColor));
    for (const diag of result.syntaxDiagnostics) {
      lines.push(
        `- ${diag.filePath}:${String(diag.line)}:${String(diag.column)} (TS${String(diag.code)}): ${redactSecretsInText(diag.message)}`,
      );
    }
  }

  for (const finding of result.findings) {
    const label = `[${finding.severity.toUpperCase()}] ${finding.title}`;
    lines.push('');
    lines.push(DIVIDER);
    lines.push('');
    lines.push(colorize(label, colorForSeverity(finding.severity), useColor));
    lines.push('');
    lines.push(`File:       ${finding.filePath}`);
    lines.push(`Line:       ${String(finding.line)}`);
    lines.push(
      `Rule:       ${finding.ruleId} (${finding.category}, confidence: ${finding.confidence})`,
    );
    lines.push('');
    lines.push('Problem:');
    lines.push(finding.description);
    if (finding.evidence.trim().length > 0) {
      lines.push('');
      lines.push('Evidence:');
      lines.push(redactSecretsInText(finding.evidence));
    }
    lines.push('');
    lines.push('Recommendation:');
    lines.push(finding.recommendation);
  }

  if (result.findings.length === 0 && result.syntaxDiagnostics.length === 0) {
    lines.push('');
    lines.push(
      colorize(
        'No issues detected by the currently implemented static rules and syntax checks.',
        ANSI.green,
        useColor,
      ),
    );
  }

  lines.push('');
  lines.push(DIVIDER);
  lines.push('');
  lines.push('Notes:');
  for (const note of result.limitations) {
    lines.push(`- ${note}`);
  }
  lines.push('');
  lines.push(colorize('SCAN COMPLETED', ANSI.bold, useColor));
  return `${lines.join('\n')}\n`;
}

/**
 * Formats a local repository scan result as deterministic, machine-readable JSON.
 */
export function formatScanResultAsJson(result: LocalScanResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}

function escapeInlineCode(value: string): string {
  return value.replace(/`/g, "'").replace(/\r?\n/g, ' ');
}

/**
 * Formats a local repository scan result as a team-shareable Markdown report with safe fences.
 */
export function formatScanResultAsMarkdown(result: LocalScanResult): string {
  const lines: string[] = [];

  lines.push('# Local Repository Scan Report');
  lines.push('');
  lines.push(`- **Repository**: \`${escapeInlineCode(result.repository.name)}\``);
  lines.push(`- **Branch**: \`${escapeInlineCode(result.repository.branch ?? 'unknown')}\``);
  lines.push(`- **Scan Timestamp**: \`${result.timestamp}\``);
  lines.push(`- **Mode**: Offline syntax-only static analysis (\`${result.scope}\`)`);
  lines.push(`- **Tool Version**: \`${result.version}\``);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push('| Metric | Count |');
  lines.push('| --- | ---: |');
  lines.push(`| Files discovered | ${String(result.summary.filesDiscovered)} |`);
  lines.push(`| Files analyzed | ${String(result.summary.filesAnalyzed)} |`);
  lines.push(`| Files/dirs skipped | ${String(result.summary.filesSkipped)} |`);
  lines.push(`| Syntax diagnostics | ${String(result.summary.syntaxDiagnostics)} |`);
  lines.push(`| Potential issues | ${String(result.summary.totalFindings)} |`);
  lines.push(`| CRITICAL | ${String(result.summary.bySeverity.critical)} |`);
  lines.push(`| HIGH | ${String(result.summary.bySeverity.high)} |`);
  lines.push(`| MEDIUM | ${String(result.summary.bySeverity.medium)} |`);
  lines.push(`| LOW | ${String(result.summary.bySeverity.low)} |`);

  lines.push('');
  lines.push('## Findings');
  lines.push('');
  if (result.findings.length === 0) {
    lines.push('No issues were detected by the currently implemented static analysis rules.');
  } else {
    for (const finding of result.findings) {
      const safeEvidence = redactSecretsInText(finding.evidence);
      const fence = formatCodeFence(safeEvidence);

      lines.push(`### [${finding.severity.toUpperCase()}] ${finding.ruleId} — ${finding.title}`);
      lines.push('');
      lines.push(`- **File**: \`${escapeInlineCode(finding.filePath)}\``);
      lines.push(`- **Line**: ${String(finding.line)} (column ${String(finding.column)})`);
      lines.push(`- **Category / Confidence**: ${finding.category} / ${finding.confidence}`);
      lines.push(`- **Fingerprint**: \`${finding.fingerprint}\``);
      lines.push('');
      lines.push(`**Problem:** ${finding.description}`);
      if (safeEvidence.trim().length > 0) {
        lines.push('');
        lines.push('**Evidence:**');
        lines.push('');
        lines.push(fence);
        lines.push(safeEvidence);
        lines.push(fence);
      }
      lines.push('');
      lines.push(`**Recommendation:** ${finding.recommendation}`);
      lines.push('');
    }
  }

  if (result.syntaxDiagnostics.length > 0) {
    lines.push('');
    lines.push('## Syntax Diagnostics');
    lines.push('');
    lines.push('| File | Line:Col | Code | Message |');
    lines.push('| --- | --- | --- | --- |');
    for (const diag of result.syntaxDiagnostics) {
      const msg = redactSecretsInText(diag.message).replace(/\|/g, '\\|');
      lines.push(
        `| \`${escapeInlineCode(diag.filePath)}\` | ${String(diag.line)}:${String(diag.column)} | TS${String(diag.code)} | ${msg} |`,
      );
    }
  }

  if (result.skippedFiles.length > 0) {
    lines.push('');
    lines.push('## Skipped Entries');
    lines.push('');
    lines.push(`Summary: ${summarizeSkipReasons(result.skippedFiles).join(', ')}`);
  }

  lines.push('');
  lines.push('## Scope & Limitations');
  lines.push('');
  for (const note of result.limitations) {
    lines.push(`- ${note}`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Formats Git hook install/status/uninstall output cleanly for terminal display.
 */
export function formatHookOperationResult(result: HookOperationResult): string {
  const lines: string[] = [];
  lines.push(result.message);
  lines.push(`Repository: ${result.repositoryRoot}`);
  lines.push(
    `Hooks dir:  ${result.hooksDir}${result.isLinkedWorktree ? ' (linked worktree)' : ''}`,
  );
  lines.push('');
  for (const hook of result.hooks) {
    lines.push(`- ${hook.hookName}: ${hook.state} (${hook.detail})`);
  }
  lines.push('');
  lines.push('Note: Git hooks are local to this clone and are not transferred by GitHub.');
  return `${lines.join('\n')}\n`;
}
