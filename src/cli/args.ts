import { ValidationError } from '../utils/errors.js';
import type { HookAction, OutputFormat, ParsedCliCommand } from './cli.types.js';

const VALID_FORMATS = new Set<string>(['text', 'json', 'markdown']);
const VALID_HOOK_ACTIONS = new Set<string>(['install', 'status', 'uninstall']);

function parseFormatValue(raw: string): OutputFormat {
  const normalized = raw.trim().toLowerCase();
  if (!VALID_FORMATS.has(normalized)) {
    throw new ValidationError(
      `Invalid --format value "${raw}". Expected one of: text, json, markdown.`,
    );
  }
  return normalized as OutputFormat;
}

function readFlagValue(
  argv: ReadonlyArray<string>,
  index: number,
  flagName: string,
): { value: string; nextIndex: number } {
  const next = argv[index + 1];
  if (next === undefined || next.length === 0 || next.startsWith('-')) {
    throw new ValidationError(`Missing value for ${flagName}.`);
  }
  return { value: next, nextIndex: index + 1 };
}

function parseScanArgs(args: ReadonlyArray<string>): ParsedCliCommand {
  let targetPath: string | null = null;
  let format: OutputFormat = 'text';
  let outputPath: string | null = null;
  let noColor = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined) {
      continue;
    }

    if (token === '--help' || token === '-h') {
      return { kind: 'help' };
    }

    if (token === '--no-color') {
      noColor = true;
      continue;
    }

    if (token === '--format') {
      const read = readFlagValue(args, i, '--format');
      format = parseFormatValue(read.value);
      i = read.nextIndex;
      continue;
    }

    if (token.startsWith('--format=')) {
      format = parseFormatValue(token.slice('--format='.length));
      continue;
    }

    if (token === '--output' || token === '-o') {
      const read = readFlagValue(args, i, token);
      outputPath = read.value;
      i = read.nextIndex;
      continue;
    }

    if (token.startsWith('--output=')) {
      const value = token.slice('--output='.length);
      if (value.length === 0) {
        throw new ValidationError('Missing value for --output.');
      }
      outputPath = value;
      continue;
    }

    if (token.startsWith('-')) {
      throw new ValidationError(`Unknown option for scan command: "${token}".`);
    }

    if (targetPath !== null) {
      throw new ValidationError(
        `Unexpected extra positional argument "${token}". Provide at most one directory path.`,
      );
    }
    targetPath = token;
  }

  return {
    kind: 'scan',
    targetPath: targetPath ?? '.',
    format,
    outputPath,
    noColor,
  };
}

function parseHookArgs(args: ReadonlyArray<string>): ParsedCliCommand {
  let action: HookAction | null = null;
  let targetPath: string | null = null;

  for (const token of args) {
    if (token === '--help' || token === '-h') {
      return { kind: 'help' };
    }

    if (token.startsWith('-')) {
      throw new ValidationError(`Unknown option for hook command: "${token}".`);
    }

    if (action === null) {
      if (!VALID_HOOK_ACTIONS.has(token)) {
        throw new ValidationError(
          `Unknown hook subcommand "${token}". Expected one of: install, status, uninstall.`,
        );
      }
      action = token as HookAction;
      continue;
    }

    if (targetPath !== null) {
      throw new ValidationError(
        `Unexpected extra positional argument "${token}". Provide at most one directory path.`,
      );
    }
    targetPath = token;
  }

  if (action === null) {
    throw new ValidationError(
      'Missing hook subcommand. Expected one of: install, status, uninstall.',
    );
  }

  return {
    kind: 'hook',
    action,
    targetPath: targetPath ?? '.',
  };
}

/**
 * Parses CLI arguments strictly without dynamic evaluation or shell expansion.
 */
export function parseCliArgs(argv: ReadonlyArray<string>): ParsedCliCommand {
  if (argv.length === 0) {
    return { kind: 'help' };
  }

  const first = argv[0];
  if (first === undefined || first === '--help' || first === '-h' || first === 'help') {
    return { kind: 'help' };
  }
  if (first === '--version' || first === '-v' || first === 'version') {
    return { kind: 'version' };
  }
  if (first === 'scan') {
    return parseScanArgs(argv.slice(1));
  }
  if (first === 'hook') {
    return parseHookArgs(argv.slice(1));
  }

  throw new ValidationError(
    `Unknown command "${first}". Run "ai-pr-reviewer --help" for available commands.`,
  );
}

/**
 * Builds concise CLI usage documentation.
 */
export function formatCliHelp(): string {
  return [
    'AI Pull Request Reviewer — Local Repository Scanner (Offline Static Analysis)',
    '',
    'Usage:',
    '  ai-pr-reviewer scan [directory] [options]',
    '  ai-pr-reviewer hook <install|status|uninstall> [directory]',
    '  ai-pr-reviewer --help',
    '  ai-pr-reviewer --version',
    '',
    'Scan Options:',
    '  --format <text|json|markdown>  Output format (default: text)',
    '  --output, -o <path>            Write report safely to a new file (refuses overwrite)',
    '  --no-color                     Disable ANSI colors in terminal output',
    '',
    'Hook Commands:',
    '  hook install [directory]       Install local post-merge and post-rewrite hooks',
    '  hook status [directory]        Inspect installed hook status',
    '  hook uninstall [directory]     Remove only hooks owned by ai-pr-reviewer',
    '',
    'Notes:',
    '  - Runs purely offline using syntax-only JS/TS AST analysis (no MySQL, Redis, or Gemini).',
    '  - Never executes repository code or follows symbolic links.',
    '  - Git hooks are local to this clone and are not transferred by GitHub.',
  ].join('\n');
}
