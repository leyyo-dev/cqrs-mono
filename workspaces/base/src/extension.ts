import { lifecycleExtensions, packageGuard } from '@leyyo/core';
import { commandBus } from './command.ts';
import { cqrsMetrics } from './metrics.ts';
import { queryBus } from './query.ts';

/**
 * When the handlers of the process are mounted and forgotten, for hosts whose consumers run
 * outside the lifecycle's order: a queue's workers start at bootstrap and stop at shutdown, while
 * the lifecycle mounts the handlers after the bootstrap hooks and forgets them after the drain.
 */
export interface CqrsLifecycle {
  /**
   * Keeps the handlers mounted after the drain, until `release()`: a host calls it at bootstrap
   * and `release()` once its consumers stopped, so no message they take meets a bus without
   * handlers. A message received before the handlers are mounted waits for them in any case.
   */
  hold(): void;
  /** Ends a hold; the last one forgets the handlers when the lifecycle has let them go already. */
  release(): void;
  /** Forgets the holds. Only for tests. */
  $testReset(): void;
}

class CqrsLifecycleImpl implements CqrsLifecycle {
  private _holds = 0;
  private _isLetGo = false;

  hold(): void {
    this._holds++;
  }

  release(): void {
    if (this._holds === 0) {
      return;
    }
    this._holds--;
    if (this._holds === 0 && this._isLetGo) {
      this._unmount();
    }
  }

  /** The lifecycle lets the handlers go: forgotten now, or when the last hold ends. */
  letGo(): void {
    if (this._holds > 0) {
      this._isLetGo = true;
      return;
    }
    this._unmount();
  }

  /** The lifecycle starts again: nothing is let go. */
  start(): void {
    this._isLetGo = false;
    commandBus.starting();
    queryBus.starting();
  }

  $testReset(): void {
    this._holds = 0;
    this._isLetGo = false;
  }

  private _unmount(): void {
    this._isLetGo = false;
    commandBus.unmount();
    queryBus.unmount();
  }
}

const lifecycleImpl = new CqrsLifecycleImpl();

/** When the handlers are mounted and forgotten: `cqrsLifecycle.hold()`, `.release()`. */
export const cqrsLifecycle: CqrsLifecycle = lifecycleImpl;

// Before the bootstrap hooks a received message is told to wait for the handlers, and the metrics
// are attached when the application has imported `@leyyo/app-infra` (never loaded from here, so an
// application without it gets no infra endpoints). After the bootstrap hooks the handlers are
// found and checked, so a command or query with no handler, or two, fails the start; after the
// drain they are forgotten, or when the last hold ends (a queue's workers stop at shutdown).
lifecycleExtensions.add({
  name: 'leyyo.cqrs.handlers',
  bootstrap: async () => {
    lifecycleImpl.start();
    if (packageGuard.has('@leyyo/app-infra')) {
      const infra = await import('@leyyo/app-infra');
      cqrsMetrics.attach(infra.metrics);
    }
  },
  attach: (container) => {
    try {
      commandBus.mount(container);
      queryBus.mount(container);
    } catch (e) {
      commandBus.unmount();
      queryBus.unmount();
      throw e;
    }
    return () => {
      lifecycleImpl.letGo();
    };
  },
});
