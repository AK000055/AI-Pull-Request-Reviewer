import { evaluateStaticAnalysisCorpus } from './static-evaluator.js';

const report = evaluateStaticAnalysisCorpus();
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (!report.releaseGates.passed) {
  process.exitCode = 1;
}
