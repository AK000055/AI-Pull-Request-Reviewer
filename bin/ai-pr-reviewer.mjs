#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const cliEntryPath = path.resolve(currentDir, '../dist/cli/index.js');

if (!fs.existsSync(cliEntryPath)) {
  process.stderr.write(
    'ai-pr-reviewer CLI build output is missing (dist/cli/index.js). Reinstall with npm scripts enabled or run "npm run build:cli".\n',
  );
  process.exitCode = 1;
} else {
  const cliModule = await import('../dist/cli/index.js');
  process.exitCode = cliModule.runCli(process.argv.slice(2));
}
