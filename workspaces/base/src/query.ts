import {
  builtin,
  defineHost,
  registry,
  stereotypes,
  testResets,
  type AnyClass,
  type UniversalDecorator,
} from '@leyyo/core';
import { CqrsBus, type CqrsReceived, type CqrsTransport, type HandlerEntryOptions } from './bus.ts';
import { FQN } from './leyyo/namespace.ts';
import './stereotypes.ts';

/** Carries the result type of a query; only in TypeScript, never set. */
declare const QUERY_RESULT: unique symbol;

/**
 * The base of a query class; its type argument is what the handler returns:
 * `class GetOrder extends QueryDto<Order | undefined>`. It has no fields and no code; it only
 * lets `cqrsQueries.ask` know the result type.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- R is a phantom type: it only carries the result type to cqrsQueries.ask
export abstract class QueryDto<R> {
  declare readonly [QUERY_RESULT]?: R;
}

/** The result type of a query class: `QueryResultOf<GetOrder>` is `Order | undefined`. */
export type QueryResultOf<Q> = Q extends QueryDto<infer R> ? R : unknown;

/** What a query handler implements: `execute` answers the query, already validated. */
export interface QueryExecutor<Q extends QueryDto<unknown>> {
  /**
   * Answers the query; it only reads, never changes state. `received` says what came with a query
   * from a transport; `{}` for one asked in the same process.
   */
  execute(query: Q, received?: CqrsReceived): Promise<QueryResultOf<Q>> | QueryResultOf<Q>;
}

/** A query class, as `route` takes it. */
type QueryClass = abstract new () => QueryDto<unknown>;

/** The queries of the process: `await cqrsQueries.ask(getOrder)`. */
export interface CqrsQueryPool {
  /**
   * Sends the queries of a class through a transport to the service that answers them, instead
   * of a local handler: `cqrsQueries.route(GetOrder, cqrsHttp('orders'))`. Only a transport that
   * brings an answer back carries queries (HTTP does, a queue does not). Call it before the
   * application starts; a handler here as well fails the start (`leyyo.cqrs.routed-and-handled`).
   * A list routes each of its classes.
   * @throws {DeveloperError} `leyyo.cqrs.not-a-message`, `leyyo.cqrs.duplicate-route`,
   * `leyyo.cqrs.transport-kind` for a transport without answers.
   */
  route(query: QueryClass | readonly QueryClass[], transport: CqrsTransport): void;
  /**
   * Asks a query of its one handler and resolves with its answer; a routed query goes to its
   * transport and resolves with the answer that comes back. The query is validated first
   * with the field rules of its class; every call writes a log line (`debug`), counts in
   * `cqrs_queries_total{name, result}` and `cqrs_query_duration_seconds{name}` (through
   * `metricFactory` of `@leyyo/core`) and runs in a trace span of its own (with a tracer). It runs in the
   * context of the caller.
   * @throws {DeveloperError} `leyyo.cqrs.unknown-message` for a query without a handler.
   * @throws {ValidationError} when the query does not pass its field rules.
   */
  ask<R>(query: QueryDto<R>): Promise<R>;
  /**
   * Answers a query that came from another service with its local handler, as `ask` does: `data`
   * is its fields as they travelled, cast and validated with the field rules of the class;
   * `received` reaches the handler.
   * @throws {DeveloperError} `leyyo.cqrs.unknown-message` when the class has no handler here.
   * @throws {ValidationError} when the data does not pass the field rules.
   */
  receive(query: AnyClass, data: unknown, received?: CqrsReceived): Promise<unknown>;
  /** Whether the query class has a handler here; `false` before the application starts. */
  has(query: AnyClass): boolean;
  /** Whether the query class is routed to a transport. */
  isRouted(query: AnyClass): boolean;
  /** Only for tests: forgets the handlers, the routes and the query classes so far. */
  $testReset(): void;
}

const queryDef = builtin(FQN.of('CqrsQuery'), () =>
  registry.define({ fqn: FQN.of('CqrsQuery'), targets: ['class'] }),
);

const queryHandlerDef = builtin(FQN.of('CqrsQueryHandler'), () => {
  registry.defineContext('query');
  return defineHost<HandlerEntryOptions>({
    fqn: FQN.of('CqrsQueryHandler'),
    context: 'query',
    stereotype: 'query-handler',
  });
});

/**
 * Marks a DTO class as a query: a question that only reads. Its fields carry the rules of
 * `@leyyo/core` (`@Field`), which `cqrsQueries.ask` checks first.
 * ```ts
 * @CqrsQuery()
 * export class GetOrder extends QueryDto<Order | undefined> {
 *   @Field('string') orderId!: string;
 * }
 * ```
 */
export const CqrsQuery = queryDef.factory((): UniversalDecorator<'class'> => (value, context) => {
  queryDef.decorate(undefined)(value, context);
  context.addInitializer(function (this: unknown) {
    stereotypes.$leyyo.mark(this as object, 'dto', { sub: 'query' });
  });
});

/**
 * The one handler of a query class, created by the container like a service:
 * ```ts
 * @CqrsQueryHandler(GetOrder)
 * export class GetOrderHandler implements QueryExecutor<GetOrder> {
 *   private readonly _orders = inject(OrderRepo);
 *   execute(query: GetOrder): Promise<Order | undefined> { return this._orders.find(query.orderId); }
 * }
 * ```
 * A query with no handler, or with two, fails the start of the application.
 */
export const CqrsQueryHandler = queryHandlerDef.factory(
  <Q extends QueryDto<unknown>>(
    query: abstract new () => Q,
  ): ((
    value: abstract new (...args: never[]) => QueryExecutor<Q>,
    context: ClassDecoratorContext,
  ) => void) => queryHandlerDef.decorate({ message: query }),
);

class CqrsQueryPoolImpl implements CqrsQueryPool {
  /** The bus; the lifecycle mounts it. */
  readonly bus = new CqrsBus({
    kind: 'query',
    messageDef: () => queryDef,
    handlerDef: () => queryHandlerDef,
    level: 'debug',
  });

  route(query: QueryClass | readonly QueryClass[], transport: CqrsTransport): void {
    const list = Array.isArray(query) ? (query as readonly QueryClass[]) : [query as QueryClass];
    // Every class is checked first, so a wrong one routes none of the list.
    this.bus.routeAll(list, transport);
  }

  async ask<R>(query: QueryDto<R>): Promise<R> {
    return (await this.bus.dispatch(query)) as R;
  }

  receive(query: AnyClass, data: unknown, received: CqrsReceived = {}): Promise<unknown> {
    return this.bus.receive(query, data, received);
  }

  has(query: AnyClass): boolean {
    return this.bus.has(query);
  }

  isRouted(query: AnyClass): boolean {
    return this.bus.isRouted(query);
  }

  $testReset(): void {
    this.bus.$testReset();
  }
}

/** The queries of the process. */
export const cqrsQueries: CqrsQueryPool = new CqrsQueryPoolImpl();

/**
 * The bus of the queries, for the lifecycle.
 * @internal
 */
export const queryBus: CqrsBus = (cqrsQueries as CqrsQueryPoolImpl).bus;

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.cqrs.cqrsQueries', () => {
  cqrsQueries.$testReset();
});
