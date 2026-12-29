import type { StaticAnalysisFinding, StaticRuleId } from '../analysis/analysis.types.js';
import type { ValidatedAiFinding } from '../llm/ai.types.js';

export interface DeduplicateAiFindingsResult {
  findings: ValidatedAiFinding[];
  suppressedDuplicatesCount: number;
}

const STATIC_RULE_CONCEPT_KEYWORDS: Readonly<Record<StaticRuleId, ReadonlyArray<string>>> = {
  SEC001: ['secret', 'credential', 'token', 'apikey', 'password', 'private', 'pem', 'hardcoded'],
  SEC002: ['eval', 'function', 'settimeout', 'setinterval', 'vm', 'dynamic', 'execution'],
  SEC003: ['exec', 'execsync', 'spawn', 'execfile', 'shell', 'child_process', 'command'],
  SEC004: [
    'sql',
    'query',
    'execute',
    'queryrawunsafe',
    'executerawunsafe',
    'interpolation',
    'concatenation',
  ],
  SEC005: ['innerhtml', 'outerhtml', 'dangerouslysetinnerhtml', 'document.write', 'xss', 'html'],
  SEC006: [
    'md5',
    'sha1',
    'createhash',
    'createcipher',
    'rejectunauthorized',
    'math.random',
    'tls',
    'crypto',
  ],
  REL001: ['catch', 'empty', 'swallow', 'swallows', 'ignored', 'silent'],
  REL002: ['assignment', 'condition', 'nan', 'equality'],
};

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'into',
  'using',
  'without',
  'detected',
  'potential',
  'missing',
  'line',
  'code',
]);

function extractConceptTokens(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z0-9_$.]{2,}/g) ?? [];
  const tokens = new Set<string>();
  for (const raw of matches) {
    if (!STOP_WORDS.has(raw)) {
      tokens.add(raw);
    }
  }
  return tokens;
}

function jaccardSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const item of left) {
    if (right.has(item)) {
      intersection += 1;
    }
  }
  const union = left.size + right.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function linesOverlapOrAdjacent(
  leftStart: number,
  leftEnd: number,
  rightStart: number,
  rightEnd: number,
): boolean {
  return leftStart <= rightEnd + 1 && rightStart <= leftEnd + 1;
}

function isConservativeDuplicateOfStatic(
  aiFinding: ValidatedAiFinding,
  staticFinding: StaticAnalysisFinding,
): boolean {
  if (aiFinding.filePath !== staticFinding.filePath) {
    return false;
  }

  if (
    !linesOverlapOrAdjacent(
      aiFinding.line,
      aiFinding.endLine,
      staticFinding.line,
      staticFinding.endLine,
    )
  ) {
    return false;
  }

  const aiTokens = extractConceptTokens(
    `${aiFinding.title} ${aiFinding.description} ${aiFinding.evidence}`,
  );
  const staticTokens = extractConceptTokens(`${staticFinding.title} ${staticFinding.evidence}`);

  const ruleKeywords = STATIC_RULE_CONCEPT_KEYWORDS[staticFinding.ruleId];
  const matchedConceptKeywords = ruleKeywords.filter(
    (keyword) =>
      aiTokens.has(keyword) &&
      (staticTokens.has(keyword) || aiFinding.category === staticFinding.category),
  );

  // Conservative rule: same category + specific sink/pattern keyword overlap, OR high textual/evidence similarity
  if (aiFinding.category === staticFinding.category && matchedConceptKeywords.length >= 1) {
    const evidenceSimilarity = jaccardSimilarity(
      extractConceptTokens(aiFinding.evidence),
      extractConceptTokens(staticFinding.evidence),
    );
    if (evidenceSimilarity >= 0.35 || matchedConceptKeywords.length >= 2) {
      return true;
    }
  }

  const overallSimilarity = jaccardSimilarity(aiTokens, staticTokens);
  return aiFinding.category === staticFinding.category && overallSimilarity >= 0.55;
}

/**
 * Conservatively deduplicates AI findings against deterministic Tier-1 static findings
 * and intra-batch AI duplicates without ever removing static findings or suppressing
 * distinct findings that merely happen to share a file and line number.
 */
export function deduplicateAiFindings(params: {
  staticFindings: ReadonlyArray<StaticAnalysisFinding>;
  aiFindings: ReadonlyArray<ValidatedAiFinding>;
}): DeduplicateAiFindingsResult {
  const retained: ValidatedAiFinding[] = [];
  const seenAiFingerprints = new Set<string>();
  let suppressedDuplicatesCount = 0;

  for (const aiFinding of params.aiFindings) {
    if (seenAiFingerprints.has(aiFinding.fingerprint)) {
      suppressedDuplicatesCount += 1;
      continue;
    }

    const overlapsStatic = params.staticFindings.some((sf) =>
      isConservativeDuplicateOfStatic(aiFinding, sf),
    );
    if (overlapsStatic) {
      suppressedDuplicatesCount += 1;
      continue;
    }

    seenAiFingerprints.add(aiFinding.fingerprint);
    retained.push(aiFinding);
  }

  return {
    findings: retained,
    suppressedDuplicatesCount,
  };
}
