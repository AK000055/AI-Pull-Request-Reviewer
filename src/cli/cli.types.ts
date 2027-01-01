import type {
  FindingCategory,
  FindingConfidence,
  FindingSeverity,
  SanitizedParseDiagnostic,
  StaticRuleId,
  SupportedAnalysisLanguage,
} from '../modules/analysis/analysis.types.js';

export type OutputFormat = 'text' | 'json' | 'markdown';

export type HookAction = 'install' | 'status' | 'uninstall';

export type ParsedCliCommand =
  | { kind: 'help' }
  | { kind: 'version' }
  | {
      kind: 'scan';
      targetPath: string;
      format: OutputFormat;
      outputPath: string | null;
      noColor: boolean;
    }
  | {
      kind: 'hook';
      action: HookAction;
      targetPath: string;
    };

export interface CliLimits {
  maxFileBytes: number;
  maxFiles: number;
  maxTotalBytes: number;
}

export const DEFAULT_CLI_LIMITS: Readonly<CliLimits> = {
  maxFileBytes: 2 * 1024 * 1024, // 2 MiB per source file
  maxFiles: 1000, // 1,000 analyzed source files
  maxTotalBytes: 50 * 1024 * 1024, // 50 MiB aggregate source content
};

export type LocalSkipReason =
  | 'excluded_directory'
  | 'symlink_or_reparse'
  | 'outside_root'
  | 'unsafe_path'
  | 'binary_extension'
  | 'binary_content'
  | 'lockfile'
  | 'generated_or_minified'
  | 'declaration_file'
  | 'unsupported_extension'
  | 'file_too_large'
  | 'aggregate_size_limit'
  | 'file_count_limit'
  | 'unreadable'
  | 'parse_error'
  | 'rule_error';

export interface DiscoveredSourceFile {
  relativePath: string;
  language: SupportedAnalysisLanguage;
  sizeBytes: number;
  content: string;
}

export interface LocalSkippedFile {
  path: string;
  reason: LocalSkipReason;
  detail: string;
}

export interface RepositoryScanDiscovery {
  repositoryRoot: string;
  repositoryName: string;
  branch: string | null;
  filesDiscovered: number;
  files: DiscoveredSourceFile[];
  skippedFiles: LocalSkippedFile[];
  aggregateBytesRead: number;
  limits: CliLimits;
}

export interface LocalSyntaxDiagnostic extends SanitizedParseDiagnostic {
  filePath: string;
}

export interface LocalFinding {
  ruleId: StaticRuleId;
  title: string;
  category: FindingCategory;
  severity: FindingSeverity;
  confidence: FindingConfidence;
  filePath: string;
  line: number;
  endLine: number;
  column: number;
  endColumn: number;
  description: string;
  evidence: string;
  recommendation: string;
  fingerprint: string;
  source: 'static';
  scope: 'repository-wide';
}

export interface SeveritySummary {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

export interface LocalScanResult {
  tool: 'ai-pr-reviewer';
  version: string;
  mode: 'local-static';
  scope: 'repository-wide';
  timestamp: string;
  repository: {
    name: string;
    branch: string | null;
  };
  summary: {
    filesDiscovered: number;
    filesAnalyzed: number;
    filesSkipped: number;
    totalFindings: number;
    syntaxDiagnostics: number;
    duplicateFindingsRemoved: number;
    aggregateBytesRead: number;
    bySeverity: SeveritySummary;
  };
  limits: CliLimits;
  findings: LocalFinding[];
  syntaxDiagnostics: LocalSyntaxDiagnostic[];
  skippedFiles: LocalSkippedFile[];
  limitations: string[];
  aiMode: LocalAiModeStatus;
}

/**
 * Architectural extension point for deferred Milestone 9B local Gemini support.
 * Milestone 9A operates strictly offline with zero external data transmission.
 */
export interface LocalAiModeStatus {
  enabled: false;
  provider: 'none';
  reason: 'offline_static_only_mvp';
}

export interface LocalAiReviewRequest {
  repositoryName: string;
  files: ReadonlyArray<{ filePath: string; content: string }>;
}

export interface LocalAiReviewAdapter {
  readonly id: string;
  reviewLocalFiles: (request: LocalAiReviewRequest) => Promise<ReadonlyArray<LocalFinding>>;
}

export interface GitRepositoryInfo {
  repositoryRoot: string;
  gitDir: string;
  commonDir: string;
  hooksDir: string;
  isLinkedWorktree: boolean;
  branch: string | null;
}

export type HookFileState = 'not_installed' | 'installed' | 'conflict';

export interface HookEntryStatus {
  hookName: 'post-merge' | 'post-rewrite';
  hookPath: string;
  state: HookFileState;
  detail: string;
}

export interface HookOperationResult {
  ok: boolean;
  repositoryRoot: string;
  hooksDir: string;
  isLinkedWorktree: boolean;
  hooks: HookEntryStatus[];
  message: string;
}
