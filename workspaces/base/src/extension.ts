import { lifecycleExtensions, packageGuard } from '@leyyo/core';
import { commandBus } from './command.ts';
import { cqrsMetrics } from './metrics.ts';
import { queryBus } from './query.ts';

// At bootstrap the metrics are attached when the application has imported `@leyyo/app-infra`
// (never loaded from here, so an application without it gets no infra endpoints). After the
// bootstrap hooks the handlers are found and checked, so a command or query with no handler, or
// two, fails the start; after the drain they are forgotten.
lifecycleExtensions.add({
  name: 'leyyo.cqrs.handlers',
  bootstrap: async () => {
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
      commandBus.unmount();
      queryBus.unmount();
    };
  },
});
