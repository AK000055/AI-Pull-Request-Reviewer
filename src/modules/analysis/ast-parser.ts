import ts from 'typescript';
import { sanitizeErrorForPersistence } from '../../utils/error-sanitizer.js';
import { tryNormalizeRepoRelativePath } from '../../utils/path-safety.js';
import type {
  AstParseResult,
  SanitizedParseDiagnostic,
  SupportedAnalysisLanguage,
} from './analysis.types.js';
import { redactSecretsInText } from './evidence-sanitizer.js';

interface SourceFileWithParseDiagnostics extends ts.SourceFile {
  parseDiagnostics?: unknown;
}

function isDiagnosticWithLocation(value: unknown): value is ts.DiagnosticWithLocation {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    typeof value.code === 'number' &&
    'start' in value &&
    typeof value.start === 'number' &&
    'messageText' in value
  );
}

const SCRIPT_KIND_BY_EXTENSION: Readonly<
  Record<string, { scriptKind: ts.ScriptKind; language: SupportedAnalysisLanguage }>
> = {
  '.js': { scriptKind: ts.ScriptKind.JS, language: 'javascript' },
  '.jsx': { scriptKind: ts.ScriptKind.JSX, language: 'jsx' },
  '.ts': { scriptKind: ts.ScriptKind.TS, language: 'typescript' },
  '.tsx': { scriptKind: ts.ScriptKind.TSX, language: 'tsx' },
};

const MAX_DIAGNOSTICS_REPORTED = 20;
const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 200;

/**
 * Extracts a normalized lowercase file extension from a lexically normalized POSIX path.
 */
export function getNormalizedExtension(normalizedPosixPath: string): string {
  const slashIdx = normalizedPosixPath.lastIndexOf('/');
  const baseName = slashIdx >= 0 ? normalizedPosixPath.slice(slashIdx + 1) : normalizedPosixPath;
  const dotIdx = baseName.lastIndexOf('.');
  if (dotIdx <= 0) {
    return '';
  }
  return baseName.slice(dotIdx).toLowerCase();
}

/**
 * Resolves exact TypeScript ScriptKind strictly from the validated file extension.
 */
export function resolveScriptKindForPath(
  normalizedPosixPath: string,
): { scriptKind: ts.ScriptKind; language: SupportedAnalysisLanguage } | null {
  const ext = getNormalizedExtension(normalizedPosixPath);
  if (normalizedPosixPath.toLowerCase().endsWith('.d.ts')) {
    return null;
  }
  return SCRIPT_KIND_BY_EXTENSION[ext] ?? null;
}

function readSyntaxDiagnostics(
  sourceFile: ts.SourceFile,
): ReadonlyArray<ts.DiagnosticWithLocation> {
  const extended = sourceFile as SourceFileWithParseDiagnostics;
  if (!Array.isArray(extended.parseDiagnostics)) {
    return [];
  }
  return extended.parseDiagnostics.filter(isDiagnosticWithLocation);
}

function sanitizeDiagnostic(
  sourceFile: ts.SourceFile,
  diagnostic: ts.DiagnosticWithLocation,
): SanitizedParseDiagnostic {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(diagnostic.start);
  const rawMessage = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
  const redacted = redactSecretsInText(rawMessage).replace(/\s+/g, ' ').trim();
  const message =
    redacted.length > MAX_DIAGNOSTIC_MESSAGE_LENGTH
      ? `${redacted.slice(0, MAX_DIAGNOSTIC_MESSAGE_LENGTH - 3)}...`
      : redacted;

  return {
    code: diagnostic.code,
    line: line + 1,
    column: character + 1,
    message,
  };
}

/**
 * Parses JS/JSX/TS/TSX source text purely in-process using `ts.createSourceFile()` ONLY.
 * Never calls `ts.createProgram()`, never loads `tsconfig.json`, never resolves imports,
 * never accesses the filesystem, and never executes repository code.
 */
export function parseSourceAst(rawFilePath: string, sourceContent: string): AstParseResult {
  const normalizedPath = tryNormalizeRepoRelativePath(rawFilePath);
  if (normalizedPath === null) {
    return {
      ok: false,
      filePath: '[UNSAFE_PATH]',
      language: null,
      scriptKind: null,
      sourceFile: null,
      reason: 'unsafe_path',
      diagnostics: [],
      errorMessage: 'Rejected unsafe repository file path during AST parsing',
    };
  }

  const resolved = resolveScriptKindForPath(normalizedPath);
  if (!resolved) {
    return {
      ok: false,
      filePath: normalizedPath,
      language: null,
      scriptKind: null,
      sourceFile: null,
      reason: 'unsupported_extension',
      diagnostics: [],
      errorMessage: 'Unsupported file extension for JS/TS syntax analysis',
    };
  }

  try {
    const sourceFile = ts.createSourceFile(
      normalizedPath,
      sourceContent,
      ts.ScriptTarget.Latest,
      true,
      resolved.scriptKind,
    );

    const rawDiagnostics = readSyntaxDiagnostics(sourceFile);
    if (rawDiagnostics.length > 0) {
      const diagnostics = rawDiagnostics
        .slice(0, MAX_DIAGNOSTICS_REPORTED)
        .map((diag) => sanitizeDiagnostic(sourceFile, diag));

      return {
        ok: false,
        filePath: normalizedPath,
        language: resolved.language,
        scriptKind: resolved.scriptKind,
        sourceFile: null,
        reason: 'parse_error',
        diagnostics,
        errorMessage: `Syntax parsing failed with ${String(rawDiagnostics.length)} diagnostic error(s)`,
      };
    }

    return {
      ok: true,
      filePath: normalizedPath,
      language: resolved.language,
      scriptKind: resolved.scriptKind,
      sourceFile,
      diagnostics: [],
    };
  } catch (err) {
    const sanitized = sanitizeErrorForPersistence(err, 200);
    return {
      ok: false,
      filePath: normalizedPath,
      language: resolved.language,
      scriptKind: resolved.scriptKind,
      sourceFile: null,
      reason: 'parse_error',
      diagnostics: [],
      errorMessage: `Syntax parser failed (${sanitized.code}): ${sanitized.message}`,
    };
  }
}

/**
 * Converts a 0-based AST span inside a `SourceFile` to 1-based line and column bounds.
 */
export function getNodeLocationRange(
  sourceFile: ts.SourceFile,
  node: ts.Node,
): { line: number; endLine: number; column: number; endColumn: number } {
  const startOffset = Math.max(0, node.getStart(sourceFile));
  const rawEndOffset = Math.max(startOffset, node.getEnd());
  // Anchor end position on the last inclusive character inside the node span when non-empty.
  const endOffset = rawEndOffset > startOffset ? rawEndOffset - 1 : startOffset;

  const startPos = sourceFile.getLineAndCharacterOfPosition(startOffset);
  const endPos = sourceFile.getLineAndCharacterOfPosition(endOffset);

  return {
    line: startPos.line + 1,
    endLine: Math.max(startPos.line + 1, endPos.line + 1),
    column: startPos.character + 1,
    endColumn: Math.max(1, endPos.character + 1),
  };
}
