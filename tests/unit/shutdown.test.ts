// eslint-disable-next-line no-restricted-imports -- Regression test spawns an isolated Node child process (without shell) to verify the referenced shutdown deadline timer keeps the event loop alive until timeout.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { ShutdownCoordinator } from '../../src/services/shutdown.service.js';

const silentLogger = pino({ level: 'silent' });

describe('ShutdownCoordinator', () => {
  it('runs shutdown hooks in registration order and deduplicates repeated calls', async () => {
    const order: string[] = [];
    const onExit = vi.fn();
    const coordinator = new ShutdownCoordinator({
      timeoutMs: 1000,
      logger: silentLogger,
      onExit,
    });

    coordinator.registerHook({
      name: 'first',
      close: () => {
        order.push('first');
        return Promise.resolve();
      },
    });
    coordinator.registerHook({
      name: 'second',
      close: () => {
        order.push('second');
        return Promise.resolve();
      },
    });

    const [codeA, codeB] = await Promise.all([
      coordinator.shutdown('SIGTERM'),
      coordinator.shutdown('SIGINT'),
    ]);

    expect(codeA).toBe(0);
    expect(codeB).toBe(0);
    expect(order).toEqual(['first', 'second']);
    expect(coordinator.isShuttingDown()).toBe(true);
  });

  it('continues closing subsequent hooks on error and returns non-zero code', async () => {
    const closed: string[] = [];
    const coordinator = new ShutdownCoordinator({
      timeoutMs: 1000,
      logger: silentLogger,
    });

    coordinator.registerHook({
      name: 'failing',
      close: () => Promise.reject(new Error('boom')),
    });
    coordinator.registerHook({
      name: 'cleanup',
      close: () => {
        closed.push('cleanup');
        return Promise.resolve();
      },
    });

    const code = await coordinator.shutdown('SIGTERM');
    expect(code).toBe(1);
    expect(closed).toEqual(['cleanup']);
  });

  it('returns exit code 1 if hooks exceed the bounded timeout', async () => {
    const coordinator = new ShutdownCoordinator({
      timeoutMs: 30,
      logger: silentLogger,
    });

    coordinator.registerHook({
      name: 'hung',
      close: () => new Promise<void>(() => undefined),
    });

    const code = await coordinator.shutdown('SIGTERM');
    expect(code).toBe(1);
  });

  it('keeps the event loop alive until deadline expires when hooks hang in a child process and exits non-zero', async () => {
    const serviceUrl = pathToFileURL(
      path.resolve(process.cwd(), 'src/services/shutdown.service.ts'),
    ).href;
    const childScript = [
      `import pino from 'pino';`,
      `import { ShutdownCoordinator } from ${JSON.stringify(serviceUrl)};`,
      `const coordinator = new ShutdownCoordinator({ timeoutMs: 100, logger: pino({ level: 'silent' }) });`,
      `coordinator.registerHook({ name: 'hung-no-handles', close: () => new Promise(() => undefined) });`,
      `void coordinator.shutdown('SIGTERM').then((code) => {`,
      `  process.stdout.write('SHUTDOWN_CODE=' + String(code) + '\\n');`,
      `  process.exit(code);`,
      `});`,
    ].join('\n');

    const startedAt = Date.now();
    const result = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', '--input-type=module', '-e', childScript],
          {
            cwd: process.cwd(),
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        child.on('error', reject);
        child.on('close', (exitCode) => {
          resolve({ exitCode, stdout, stderr });
        });
      },
    );
    const elapsedMs = Date.now() - startedAt;

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('SHUTDOWN_CODE=1');
    expect(elapsedMs).toBeGreaterThanOrEqual(70);
  }, 15000);
});
