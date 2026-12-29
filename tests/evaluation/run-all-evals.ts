import { evaluateAiOnlyAccuracyCorpus, evaluateAiValidationPipeline } from './ai-evaluator.js';
import { evaluateCombinedStaticAndAiCorpus } from './combined-evaluator.js';
import { evaluateStaticAnalysisCorpus } from './static-evaluator.js';

const staticOnly = evaluateStaticAnalysisCorpus();
const aiPipelineValidation = await evaluateAiValidationPipeline();
const aiOnlyMocked = await evaluateAiOnlyAccuracyCorpus();
const combinedStaticAndAiMocked = await evaluateCombinedStaticAndAiCorpus();

const allGatesPassed =
  staticOnly.releaseGates.passed &&
  aiOnlyMocked.releaseGates.passed &&
  combinedStaticAndAiMocked.releaseGates.passed;

const summary = {
  evaluationSuite: 'three_mode_deterministic_evaluation',
  note: 'Static-only runs real AST rules; AI-only and Combined modes run real production validation, provenance, and deduplication against deterministic mocked provider responses (NOT live Gemini model evaluation).',
  allGatesPassed,
  modes: {
    staticOnly,
    aiOnlyMocked,
    aiPipelineValidation,
    combinedStaticAndAiMocked,
  },
};

process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (!allGatesPassed) {
  process.exitCode = 1;
}
