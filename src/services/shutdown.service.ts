import type { Logger } from 'pino';

export interface ShutdownHook {
  name: string;
  close: () => Promise<void>;
}

export interface ShutdownCoordinatorOptions {
  timeoutMs: number;
  logger: Logger;
  onExit?: (exitCode: number) => void;
}

/**
 * Coordinates deterministic, bounded-timeout graceful shutdown across API or Worker resources
 * in strict registration order while preventing duplicate signal handling.
 */
export class ShutdownCoordinator {
  private readonly hooks: ShutdownHook[] = [];
  private readonly timeoutMs: number;
  private readonly logger: Logger;
  private readonly onExit: (exitCode: number) => void;
  private shutdownPromise: Promise<number> | null = null;
  private signalsRegistered = false;

  constructor(options: ShutdownCoordinatorOptions) {
    this.timeoutMs = options.timeoutMs;
    this.logger = options.logger;
    this.onExit =
      options.onExit ??
      ((code) => {
        process.exit(code);
      });
  }

  public registerHook(hook: ShutdownHook): void {
    this.hooks.push(hook);
  }

  public isShuttingDown(): boolean {
    return this.shutdownPromise !== null;
  }

  public attachSignalHandlers(): void {
    if (this.signalsRegistered) {
      return;
    }
    this.signalsRegistered = true;

    const handleSignal = (signal: NodeJS.Signals): void => {
      void this.shutdown(signal).then((code) => {
        this.onExit(code);
      });
    };

    process.once('SIGINT', () => {
      handleSignal('SIGINT');
    });
    process.once('SIGTERM', () => {
      handleSignal('SIGTERM');
    });
  }

  public async shutdown(reason: string): Promise<number> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = this.executeShutdown(reason);
    return this.shutdownPromise;
  }

  private async executeShutdown(reason: string): Promise<number> {
    this.logger.info({ reason, timeoutMs: this.timeoutMs }, 'Starting graceful shutdown');

    let timerId: NodeJS.Timeout | undefined;

    const drainAllHooks = async (): Promise<boolean> => {
      let hadFailure = false;
      for (const hook of this.hooks) {
        try {
          this.logger.info({ hook: hook.name }, 'Closing shutdown hook');
          await hook.close();
        } catch (err) {
          hadFailure = true;
          this.logger.error({ err, hook: hook.name }, 'Error while closing shutdown hook');
        }
      }
      return hadFailure;
    };

    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      // Keep the deadline timer referenced so Node cannot exit early with code 0
      // if shutdown hooks hang without active OS handles.
      timerId = setTimeout(() => {
        resolve('timeout');
      }, this.timeoutMs);
    });

    try {
      const result = await Promise.race([
        drainAllHooks().then((hadFailure) => (hadFailure ? ('error' as const) : ('ok' as const))),
        timeoutPromise,
      ]);

      if (result === 'timeout') {
        this.logger.error({ timeoutMs: this.timeoutMs }, 'Graceful shutdown timed out');
        return 1;
      }

      if (result === 'error') {
        this.logger.warn('Graceful shutdown completed with hook errors');
        return 1;
      }

      this.logger.info('Graceful shutdown completed cleanly');
      return 0;
    } finally {
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }
    }
  }
}
