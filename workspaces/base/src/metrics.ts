import { testResets } from '@leyyo/core';

/** A counter of `@leyyo/app-infra`, as far as the package uses it. */
interface MetricCounter {
  inc(labels: Readonly<Record<string, string>>): void;
}

/** A histogram of `@leyyo/app-infra`, as far as the package uses it. */
interface MetricHistogram {
  observe(labels: Readonly<Record<string, string>>, value: number): void;
}

/** The part of `metrics` of `@leyyo/app-infra` the package needs. */
interface MetricFactory {
  createCounter(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricCounter;
  createHistogram(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricHistogram;
}

/** Whether a message is a command or a query. */
export type CqrsKind = 'command' | 'query';

/**
 * How a call ended: handled (`ok`), refused before its handler ran because the message did not
 * pass its field rules (`invalid`), or failed in its handler (`failed`).
 */
export type CqrsResult = 'ok' | 'invalid' | 'failed';

/**
 * The Prometheus metrics of the commands and queries. Nothing is measured until they are
 * attached, which the lifecycle does only when the application has imported `@leyyo/app-infra`.
 */
export interface CqrsMetrics {
  /** Creates the metrics once; later calls do nothing. */
  attach(factory: MetricFactory): void;
  /** Counts a call by its message name and how it ended, and how long it ran. */
  called(kind: CqrsKind, name: string, result: CqrsResult, seconds: number): void;
  /** Only for tests: forgets the metrics, so another factory can be attached. */
  $testReset(): void;
}

/** The two metrics of one kind. */
interface KindMetrics {
  readonly total: MetricCounter;
  readonly duration: MetricHistogram;
}

class CqrsMetricsImpl implements CqrsMetrics {
  private _metrics: Record<CqrsKind, KindMetrics> | undefined;

  attach(factory: MetricFactory): void {
    if (this._metrics !== undefined) {
      return;
    }
    // Labels hold the message name only, never its fields.
    this._metrics = {
      command: {
        total: factory.createCounter({
          name: 'cqrs_commands_total',
          help: 'Commands sent, by how they ended',
          labelNames: ['name', 'result'],
        }),
        duration: factory.createHistogram({
          name: 'cqrs_command_duration_seconds',
          help: 'How long a command ran, with its validation',
          labelNames: ['name'],
        }),
      },
      query: {
        total: factory.createCounter({
          name: 'cqrs_queries_total',
          help: 'Queries asked, by how they ended',
          labelNames: ['name', 'result'],
        }),
        duration: factory.createHistogram({
          name: 'cqrs_query_duration_seconds',
          help: 'How long a query ran, with its validation',
          labelNames: ['name'],
        }),
      },
    };
  }

  called(kind: CqrsKind, name: string, result: CqrsResult, seconds: number): void {
    const metrics = this._metrics?.[kind];
    metrics?.total.inc({ name, result });
    metrics?.duration.observe({ name }, seconds);
  }

  $testReset(): void {
    this._metrics = undefined;
  }
}

/** The metrics of the commands and queries of the process. */
export const cqrsMetrics: CqrsMetrics = new CqrsMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.cqrs.metrics', () => {
  cqrsMetrics.$testReset();
});
