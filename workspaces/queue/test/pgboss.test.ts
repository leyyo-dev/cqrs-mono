import { afterAll, describe, expect, it } from 'vitest';
import { Container, Field, Lifecycle, Registry } from '@leyyo/core';
import { Command, CommandDto, CommandHandler, commands, type CommandExecutor } from '@leyyo/cqrs';
import { queues, workers } from '@leyyo/queue';
import { QueuePgboss } from '@leyyo/queue-pgboss';
import { SqlPostgres, type SqlPostgresOptions } from '@leyyo/sql-postgres';
import { cqrsQueue, cqrsQueueWorker } from '@leyyo/cqrs-queue';

/** A key of the tests: `QUEUE_PGBOSS_*`, else `SQL_POSTGRES_*`, as the config of the driver falls back. */
const key = (field: string): string | undefined =>
  process.env[`QUEUE_PGBOSS_${field}`] ?? process.env[`SQL_POSTGRES_${field}`];

const host = key('HOST');

// The server of `my-postgres`; the password only from QUEUE_PGBOSS_PASSWORD, like a secret.
const server: SqlPostgresOptions | undefined =
  host === undefined
    ? undefined
    : {
        host,
        port: Number(key('PORT') ?? '5432'),
        database: key('DATABASE') ?? 'postgres',
        user: key('USER') ?? 'postgres',
        password: process.env['QUEUE_PGBOSS_PASSWORD'],
      };

const schema = `cqrs_${String(Date.now())}`;

const Sent = (() => {
  @Command()
  class ShipOrder extends CommandDto {
    @Field('string') orderId!: string;
  }
  return ShipOrder;
})();

const Handled = (() => {
  @Command()
  class ShipOrder extends CommandDto {
    @Field('string') orderId!: string;
  }
  return ShipOrder;
})();

const shipped: string[] = [];

@CommandHandler(Handled)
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

// Against `my-postgres` when QUEUE_PGBOSS_HOST (or SQL_POSTGRES_HOST) is set; skipped otherwise.
describe.skipIf(server === undefined)('[2.1] pg-boss', () => {
  it('[2.1.1] a routed command reaches the handler of the other side through pg-boss', async () => {
    const queue = QueuePgboss.create()
      .configure({
        ...(server ?? { host: '', database: '', user: '' }),
        schema,
        pollingIntervalSeconds: 0.5,
      })
      .attach();
    await queue.connect();
    commands.route(Sent, cqrsQueue('orders.ship-order'));
    const worker = cqrsQueueWorker(Handled, 'orders.ship-order');
    const lifecycle = new Lifecycle({
      container: new Container({ classes: [ShipOrderHandler] }),
      registry: new Registry(),
    });
    await lifecycle.start();
    try {
      await workers.mount({ workers: [worker] });
      await commands.send(Object.assign(new Sent(), { orderId: 'o-9' }));
      await expect.poll(() => shipped, { timeout: 10_000, interval: 100 }).toEqual(['o-9']);
    } finally {
      await workers.stop();
      await lifecycle.stop();
      await queue.close();
      workers.$testReset();
      queues.$testReset();
      commands.$testReset();
    }
  }, 20_000);
});
