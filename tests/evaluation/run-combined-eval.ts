import { evaluateCombinedStaticAndAiCorpus } from './combined-evaluator.js';

const report = await evaluateCombinedStaticAndAiCorpus();
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (!report.releaseGates.passed) {
  process.exitCode = 1;
}
