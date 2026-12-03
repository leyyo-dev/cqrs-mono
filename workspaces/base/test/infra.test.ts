import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError, Field, testResets, type MetricLabels } from '@leyyo/core';
import { testTool, type RecordingInfra } from '@leyyo/core/testing';
import {
  Command,
  CommandDto,
  CommandHandler,
  commands,
  queries,
  Query,
  QueryDto,
  QueryHandler,
  type CommandExecutor,
  type QueryExecutor,
} from '@leyyo/cqrs';

afterEach(async () => {
  commands.$testReset();
  queries.$testReset();
  await testResets.$testRun();
});

/** The sum of what `name` measured under exactly `labels`, and how many measurements it took. */
function measured(
  infra: RecordingInfra,
  name: string,
  labels: MetricLabels,
): { sum: number; count: number } {
  const calls = (infra.metrics.get(name)?.calls ?? []).filter(
    (c) =>
      Object.keys(c.labels).length === Object.keys(labels).length &&
      Object.entries(labels).every(([k, v]) => c.labels[k] === v),
  );
  return { sum: calls.reduce((total, c) => total + c.value, 0), count: calls.length };
}

describe('with a metrics package plugged into the core', () => {
  test('[cqrs-t26] the metrics count every call by name and result', async () => {
    @Command()
    class SplitOrder extends CommandDto {
      @Field('leyyo.core.Integer')
      parts!: number;
    }
    @CommandHandler(SplitOrder)
    class SplitOrderHandler implements CommandExecutor<SplitOrder> {
      execute(command: SplitOrder): void {
        if (command.parts > 9) {
          throw new DeveloperError('test.cqrs.too-many-parts');
        }
      }
    }
    @Query()
    class ListParts extends QueryDto<number> {}
    @QueryHandler(ListParts)
    class ListPartsHandler implements QueryExecutor<ListParts> {
      execute(): number {
        return 2;
      }
    }
    const infra = testTool.infra();
    const lifecycle = testTool.lifecycle([SplitOrderHandler, ListPartsHandler]);
    await lifecycle.start();
    await commands.send(Object.assign(new SplitOrder(), { parts: 2 }));
    await commands.send(Object.assign(new SplitOrder(), { parts: 'x' })).catch(() => undefined);
    await commands.send(Object.assign(new SplitOrder(), { parts: 10 })).catch(() => undefined);
    assert.equal(await queries.ask(new ListParts()), 2);
    for (const result of ['ok', 'invalid', 'failed']) {
      assert.equal(
        measured(infra, 'cqrs_commands_total', { name: 'SplitOrder', result }).sum,
        1,
        result,
      );
    }
    assert.equal(measured(infra, 'cqrs_command_duration_seconds', { name: 'SplitOrder' }).count, 3);
    assert.equal(measured(infra, 'cqrs_queries_total', { name: 'ListParts', result: 'ok' }).sum, 1);
    assert.equal(measured(infra, 'cqrs_query_duration_seconds', { name: 'ListParts' }).count, 1);
    await lifecycle.stop();
  });
});
