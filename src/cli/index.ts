#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ValidationError } from '../utils/errors.js';
import { sanitizeErrorForPersistence } from '../utils/error-sanitizer.js';
import { formatCliHelp, parseCliArgs } from './args.js';
import type { LocalScanResult, OutputFormat } from './cli.types.js';
import { scanLocalRepositoryFiles } from './file-scanner.js';
import {
  formatHookOperationResult,
  formatScanResultAsJson,
  formatScanResultAsMarkdown,
  formatScanResultAsText,
} from './formatters.js';
import { getGitHookStatus, installGitHooks, uninstallGitHooks } from './git-hooks.js';
import { analyzeLocalRepository } from './local-analyzer.js';
import { writeReportSafely } from './report-writer.js';

function readPackageVersion(): string {
  try {
    const pkgPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../package.json',
    );
    const parsed: unknown = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'version' in parsed &&
      typeof parsed.version === 'string' &&
      parsed.version.trim().length > 0
    ) {
      return parsed.version.trim();
    }
  } catch {
    // Fall back silently if package metadata cannot be read.
  }
  return '0.1.0';
}

function renderReport(result: LocalScanResult, format: OutputFormat, noColor: boolean): string {
  switch (format) {
    case 'json':
      return formatScanResultAsJson(result);
    case 'markdown':
      return formatScanResultAsMarkdown(result);
    case 'text':
      return formatScanResultAsText(result, { noColor });
  }
}

export interface CliIo {
  stdout: (chunk: string) => void;
  stderr: (chunk: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (chunk: string) => {
    process.stdout.write(chunk);
  },
  stderr: (chunk: string) => {
    process.stderr.write(chunk);
  },
};

/**
 * Executes a parsed or raw CLI invocation and returns the process exit code.
 */
export function runCli(argv: ReadonlyArray<string>, io: CliIo = DEFAULT_IO): number {
  const version = readPackageVersion();

  try {
    const command = parseCliArgs(argv);

    if (command.kind === 'help') {
      io.stdout(`${formatCliHelp()}\n`);
      return 0;
    }

    if (command.kind === 'version') {
      io.stdout(`ai-pr-reviewer ${version}\n`);
      return 0;
    }

    if (command.kind === 'hook') {
      const result =
        command.action === 'install'
          ? installGitHooks(command.targetPath)
          : command.action === 'status'
            ? getGitHookStatus(command.targetPath)
            : uninstallGitHooks(command.targetPath);

      if (result.ok) {
        io.stdout(formatHookOperationResult(result));
        return 0;
      }
      io.stderr(formatHookOperationResult(result));
      return 1;
    }

    const discovery = scanLocalRepositoryFiles(command.targetPath);
    const scanResult = analyzeLocalRepository(discovery, { version });
    const rendered = renderReport(
      scanResult,
      command.format,
      command.noColor || command.outputPath !== null,
    );

    if (command.outputPath !== null) {
      const writtenPath = writeReportSafely(command.outputPath, rendered);
      io.stdout(`Report written safely to ${writtenPath}\n`);
      return 0;
    }

    io.stdout(rendered);
    return 0;
  } catch (err) {
    if (err instanceof ValidationError) {
      io.stderr(`Error: ${err.message}\n`);
      return 2;
    }
    const sanitized = sanitizeErrorForPersistence(err, 240);
    io.stderr(`Error (${sanitized.code}): ${sanitized.message}\n`);
    return 1;
  }
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) {
    return false;
  }
  try {
    return fs.realpathSync.native(entry) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isExecutedDirectly()) {
  process.exitCode = runCli(process.argv.slice(2));
}
