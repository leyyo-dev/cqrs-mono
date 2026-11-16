import {
  metricFactory,
  testResets,
  type MetricCounter,
  type MetricHistogram,
  type MetricSpec,
} from '@leyyo/core';

/** Whether a message is a command or a query. */
export type CqrsKind = 'command' | 'query';

/**
 * How a call ended: handled (`ok`), refused before its handler ran because the message did not
 * pass its field rules (`invalid`), or failed in its handler (`failed`).
 */
export type CqrsResult = 'ok' | 'invalid' | 'failed';

/**
 * The Prometheus metrics of the commands and queries, created through `metricFactory` of
 * `@leyyo/core` at their first use. Nothing is measured until the application plugs a metrics
 * package into the core.
 */
export interface CqrsMetrics {
  /** Counts a call by its message name and how it ended, and how long it ran. */
  called(kind: CqrsKind, name: string, result: CqrsResult, seconds: number): void;
  /** Only for tests: forgets the metrics, so they are created again at their next use. */
  $testReset(): void;
}

/** The two metrics of one kind. */
interface KindMetrics {
  readonly total: MetricCounter;
  readonly duration: MetricHistogram;
}

/** The counter and the histogram of each kind; labels hold the message name only, never its fields. */
const SPECS: Record<CqrsKind, { readonly total: MetricSpec; readonly duration: MetricSpec }> = {
  command: {
    total: {
      name: 'cqrs_commands_total',
      help: 'Commands sent, by how they ended',
      labelNames: ['name', 'result'],
    },
    duration: {
      name: 'cqrs_command_duration_seconds',
      help: 'How long a command ran, with its validation',
      labelNames: ['name'],
    },
  },
  query: {
    total: {
      name: 'cqrs_queries_total',
      help: 'Queries asked, by how they ended',
      labelNames: ['name', 'result'],
    },
    duration: {
      name: 'cqrs_query_duration_seconds',
      help: 'How long a query ran, with its validation',
      labelNames: ['name'],
    },
  },
};

class CqrsMetricsImpl implements CqrsMetrics {
  private readonly _metrics = new Map<CqrsKind, KindMetrics>();

  called(kind: CqrsKind, name: string, result: CqrsResult, seconds: number): void {
    const metrics = this._of(kind);
    metrics.total.inc({ name, result });
    metrics.duration.observe({ name }, seconds);
  }

  $testReset(): void {
    this._metrics.clear();
  }

  /** The metrics of `kind`, created at their first use. */
  private _of(kind: CqrsKind): KindMetrics {
    let metrics = this._metrics.get(kind);
    if (metrics === undefined) {
      metrics = {
        total: metricFactory.createCounter(SPECS[kind].total),
        duration: metricFactory.createHistogram(SPECS[kind].duration),
      };
      this._metrics.set(kind, metrics);
    }
    return metrics;
  }
}

/** The metrics of the commands and queries of the process. */
export const cqrsMetrics: CqrsMetrics = new CqrsMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.cqrs.metrics', () => {
  cqrsMetrics.$testReset();
});
