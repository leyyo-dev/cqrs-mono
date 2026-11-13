import { afterEach, describe, expect, it } from 'vitest';
import { Container, DeveloperError, Field, Lifecycle, Registry } from '@leyyo/core';
import { metrics } from '@leyyo/app-infra';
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

afterEach(() => {
  commands.$testReset();
  queries.$testReset();
});

describe('[2.1] with @leyyo/app-infra', () => {
  it('[2.1.1] the metrics are attached at start and count every call by name and result', async () => {
    @Command()
    class SplitOrder extends CommandDto {
      @Field('integer') parts!: number;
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
    const lifecycle = new Lifecycle({
      container: new Container({ classes: [SplitOrderHandler, ListPartsHandler] }),
      registry: new Registry(),
    });
    await lifecycle.start();
    await commands.send(Object.assign(new SplitOrder(), { parts: 2 }));
    await commands.send(Object.assign(new SplitOrder(), { parts: 'x' })).catch(() => undefined);
    await commands.send(Object.assign(new SplitOrder(), { parts: 10 })).catch(() => undefined);
    expect(await queries.ask(new ListParts())).toBe(2);
    const text = await metrics.render();
    for (const line of [
      'cqrs_commands_total{name="SplitOrder",result="ok"} 1',
      'cqrs_commands_total{name="SplitOrder",result="invalid"} 1',
      'cqrs_commands_total{name="SplitOrder",result="failed"} 1',
      'cqrs_command_duration_seconds_count{name="SplitOrder"} 3',
      'cqrs_queries_total{name="ListParts",result="ok"} 1',
      'cqrs_query_duration_seconds_count{name="ListParts"} 1',
    ]) {
      expect(text, line).toContain(line);
    }
    await lifecycle.stop();
  });
});
