import { afterAll, describe, test, vi } from 'vitest';
import { Field } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  CqrsCommand,
  CommandDto,
  CqrsCommandHandler,
  cqrsCommands,
  type CommandExecutor,
} from '@leyyo/cqrs';
import { queues, workers } from '@leyyo/queue';
import { QueuePgboss } from '@leyyo/queue-pgboss';
import { SqlPostgres, type SqlPostgresOptions } from '@leyyo/sql-postgres';
import { cqrsQueue, cqrsQueueWorker } from '@leyyo/cqrs-queue';
import { vitestKit } from '@leyyo/test/vitest';

/** A key of the tests: `QUEUE_PGBOSS_*`, else `SQL_POSTGRES_*`, as the config of the driver falls back. */
const pgboss = testTool.envOf('QUEUE_PGBOSS');
const postgres = testTool.envOf('SQL_POSTGRES');
const key = (field: string): string | undefined => pgboss[field] ?? postgres[field];

const host = key('host');

// The server of `ly-postgres`; the password only from QUEUE_PGBOSS_PASSWORD, like a secret.
const server: SqlPostgresOptions | undefined =
  host === undefined
    ? undefined
    : {
        host,
        port: Number(key('port') ?? '35432'),
        database: key('database') ?? 'postgres',
        user: key('user') ?? 'postgres',
        password: pgboss['password'],
      };

const schema = `cqrs_${String(Date.now())}`;

const Sent = (() => {
  @CqrsCommand()
  class ShipOrder extends CommandDto {
    @Field('string')
    orderId!: string;
  }
  return ShipOrder;
})();

const Handled = (() => {
  @CqrsCommand()
  class ShipOrder extends CommandDto {
    @Field('string')
    orderId!: string;
  }
  return ShipOrder;
})();

const shipped: string[] = [];

@CqrsCommandHandler(Handled)
class ShipOrderHandler implements CommandExecutor<InstanceType<typeof Handled>> {
  execute(command: InstanceType<typeof Handled>): void {
    shipped.push(command.orderId);
  }
}

afterAll(async () => {
  if (server === undefined) {
    return;
  }
  const database = SqlPostgres.create('cqrs-cleanup').configure(server).$leyyo.build();
  await database.connect();
  await database.native.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await database.close();
});

// Against `ly-postgres` when QUEUE_PGBOSS_HOST (or SQL_POSTGRES_HOST) is set; skipped otherwise.
describe.skipIf(server === undefined)('pg-boss', () => {
  vitestKit.useRealRun({
    package: '@leyyo/cqrs-queue',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  test('[cqrs-t47] a routed command reaches the handler of the other side through pg-boss', async () => {
    const queue = QueuePgboss.create()
      .configure({
        ...(server ?? { host: '', database: '', user: '' }),
        schema,
        pollingIntervalSeconds: 0.5,
      })
      .attach();
    await queue.connect();
    cqrsCommands.route(Sent, cqrsQueue('orders.ship-order'));
    const worker = cqrsQueueWorker(Handled, 'orders.ship-order');
    const lifecycle = testTool.lifecycle([ShipOrderHandler]);
    await lifecycle.start();
    try {
      await workers.mount({ workers: [worker] });
      await cqrsCommands.send(Object.assign(new Sent(), { orderId: 'o-9' }));
      await vi.waitFor(
        () => {
          testMatch.same(shipped, ['o-9']);
        },
        { timeout: 10_000, interval: 100 },
      );
    } finally {
      await workers.stop();
      await lifecycle.stop();
      await queue.close();
      workers.$testReset();
      queues.$testReset();
      cqrsCommands.$testReset();
    }
  }, 20_000);
});
