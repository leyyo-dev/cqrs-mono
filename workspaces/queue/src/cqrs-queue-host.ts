import { Injectable, OnBootstrap, OnShutdown } from '@leyyo/core';
import { cqrsLifecycle } from '@leyyo/cqrs';
import { QueueHost } from '@leyyo/queue';

/**
 * Keeps the command handlers mounted for as long as the workers of the queues run: `QueueHost`
 * starts them at bootstrap and stops them at shutdown, while the lifecycle mounts the handlers
 * after the bootstrap hooks and forgets them after the drain. A job taken before the handlers are
 * mounted waits for them (`@leyyo/cqrs`); this host holds them until the workers stopped, so no
 * job meets a bus without handlers. Joins the application when the package is imported; never
 * call it yourself.
 */
@Injectable()
export class CqrsQueueHost {
  /** Holds the handlers, before the workers start. */
  @OnBootstrap({ before: [QueueHost] })
  hold(): void {
    cqrsLifecycle.hold();
  }

  /** Lets the handlers go, once the workers stopped. */
  @OnShutdown({ after: [QueueHost] })
  release(): void {
    cqrsLifecycle.release();
  }
}
