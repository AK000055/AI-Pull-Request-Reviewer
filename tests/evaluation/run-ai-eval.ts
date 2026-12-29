import { evaluateAiOnlyAccuracyCorpus, evaluateAiValidationPipeline } from './ai-evaluator.js';

const pipelineValidation = await evaluateAiValidationPipeline();
const labelledAccuracy = await evaluateAiOnlyAccuracyCorpus();

process.stdout.write(
  `${JSON.stringify(
    {
      pipelineValidation,
      labelledAccuracy,
    },
    null,
    2,
  )}\n`,
);
if (!labelledAccuracy.releaseGates.passed) {
  process.exitCode = 1;
}
