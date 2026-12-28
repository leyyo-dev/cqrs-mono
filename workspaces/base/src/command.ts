import {
  builtin,
  defineHost,
  registry,
  stereotypes,
  testResets,
  type AnyClass,
  type UniversalDecorator,
} from '@leyyo/core';
import {
  CqrsBus,
  type CommandTransaction,
  type CqrsReceived,
  type CqrsTransport,
  type HandlerEntryOptions,
} from './bus.ts';
import { FQN } from './leyyo/namespace.ts';
import './stereotypes.ts';

/** Carries the result type of a command; only in TypeScript, never set. */
declare const COMMAND_RESULT: unique symbol;

/**
 * The base of a command class; its type argument is what the handler returns, at most one value
 * (the id of a new record) or nothing: `class CreateOrder extends CommandDto<string>`. It has no
 * fields and no code; it only lets `commands.send` know the result type.
 */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- R is a phantom type: it only carries the result type to commands.send
export abstract class CommandDto<R = void> {
  declare readonly [COMMAND_RESULT]?: R;
}

/** The result type of a command class: `CommandResultOf<CreateOrder>` is `string`. */
export type CommandResultOf<C> = C extends CommandDto<infer R> ? R : unknown;

/**
 * What a command handler implements: `execute` runs the command, already validated, and returns
 * at most one value.
 */
export interface CommandExecutor<C extends CommandDto<unknown>> {
  /**
   * Runs the command; it may change state and publish events. `received` says what came with a
   * command from a transport (its `dataVersion`); `{}` for one sent in the same process.
   */
  execute(command: C, received?: CqrsReceived): Promise<CommandResultOf<C>> | CommandResultOf<C>;
}

/** Options of `@CommandHandler`. */
export interface CommandHandlerOptions {
  /**
   * Runs the command inside the transaction of `commands.configure({ transaction })`; the
   * application fails to start when none is configured.
   */
  readonly transaction?: boolean;
}

/** Options of `commands.configure`. */
export interface CommandOptions {
  /**
   * How a transaction runs: it calls `work` inside one and commits when it resolves, rolls back
   * when it rejects. Used by the handlers with `{ transaction: true }`, e.g.
   * `(work) => database.transaction(() => work())`.
   */
  readonly transaction?: CommandTransaction;
}

/** A command class, as `route` takes it. */
type CommandClass = abstract new () => CommandDto<unknown>;

/** The commands of the process: `await commands.send(createOrder)`. */
export interface CommandPool {
  /** Sets how the transactional handlers run; call it before the application starts. */
  configure(options: CommandOptions): void;
  /**
   * Sends the commands of a class through a transport to the service that handles them, instead
   * of a local handler: `commands.route(CreateOrder, cqrsQueue('orders.create-order'))`. Call it
   * before the application starts; the class then needs no handler here, and one here fails the
   * start (`leyyo.cqrs.routed-and-handled`). A list routes each of its classes:
   * `commands.route([CreateOrder, CancelOrder], cqrsHttp('orders'))`.
   * @throws {DeveloperError} `leyyo.cqrs.not-a-message` for a class without `@Command()`,
   * `leyyo.cqrs.duplicate-route` for a class routed twice.
   */
  route(command: CommandClass | readonly CommandClass[], transport: CqrsTransport): void;
  /**
   * Sends a command to its one handler and resolves with what it returns; a routed command goes
   * to its transport, which resolves with what comes back (the handler's result over HTTP, the
   * id of the job through a queue). The command is
   * validated first with the field rules of its class; every call writes a log line (`info`),
   * counts in `cqrs_commands_total{name, result}` and `cqrs_command_duration_seconds{name}` (through
   * `metricFactory` of `@leyyo/core`) and runs in a trace span of its own (with a tracer). It runs in the
   * context of the caller, which keeps its correlation id.
   * @throws {DeveloperError} `leyyo.cqrs.unknown-message` for a command without a handler.
   * @throws {ValidationError} when the command does not pass its field rules.
   */
  send<R>(command: CommandDto<R>): Promise<R>;
  /**
   * Runs a command that came from another service (a job of a queue, an HTTP call) with its local
   * handler, as `send` does: `data` is its fields as they travelled, cast and validated with the
   * field rules of the class; `received` (its `dataVersion`) reaches the handler. The receiving
   * side of a transport calls it.
   * @throws {DeveloperError} `leyyo.cqrs.unknown-message` when the class has no handler here.
   * @throws {ValidationError} when the data does not pass the field rules.
   */
  receive(command: AnyClass, data: unknown, received?: CqrsReceived): Promise<unknown>;
  /** Whether the command class has a handler here; `false` before the application starts. */
  has(command: AnyClass): boolean;
  /** Whether the command class is routed to a transport. */
  isRouted(command: AnyClass): boolean;
  /**
   * Only for tests: forgets the handlers, the routes, the transaction and the command classes so
   * far.
   */
  $testReset(): void;
}

const commandDef = builtin(FQN.of('Command'), () =>
  registry.define({ fqn: FQN.of('Command'), targets: ['class'] }),
);

const commandHandlerDef = builtin(FQN.of('CommandHandler'), () => {
  registry.defineContext('command');
  return defineHost<HandlerEntryOptions>({
    fqn: FQN.of('CommandHandler'),
    context: 'command',
    stereotype: 'command-handler',
  });
});

/**
 * Marks a DTO class as a command: something to do, which may change state. Its fields carry the
 * rules of `@leyyo/core` (`@Field`), which `commands.send` checks first.
 * ```ts
 * @Command()
 * export class CreateOrder extends CommandDto<string> {
 *   @Field('string') customerId!: string;
 * }
 * ```
 */
export const Command = commandDef.factory((): UniversalDecorator<'class'> => (value, context) => {
  commandDef.decorate(undefined)(value, context);
  context.addInitializer(function (this: unknown) {
    stereotypes.$leyyo.mark(this as object, 'dto', { sub: 'command' });
  });
});

/**
 * The one handler of a command class, created by the container like a service:
 * ```ts
 * @CommandHandler(CreateOrder)
 * export class CreateOrderHandler implements CommandExecutor<CreateOrder> {
 *   private readonly _orders = inject(OrderRepo);
 *   async execute(command: CreateOrder): Promise<string> { ... }
 * }
 * ```
 * A command with no handler, or with two, fails the start of the application.
 */
export const CommandHandler = commandHandlerDef.factory(
  <C extends CommandDto<unknown>>(
    command: abstract new () => C,
    options: CommandHandlerOptions = {},
  ): ((
    value: abstract new (...args: never[]) => CommandExecutor<C>,
    context: ClassDecoratorContext,
  ) => void) => commandHandlerDef.decorate({ ...options, message: command }),
);

class CommandPoolImpl implements CommandPool {
  /** The bus; the lifecycle mounts it. */
  readonly bus = new CqrsBus({
    kind: 'command',
    messageDef: () => commandDef,
    handlerDef: () => commandHandlerDef,
    level: 'info',
  });

  configure(options: CommandOptions): void {
    this.bus.useTransaction(options.transaction);
  }

  route(command: CommandClass | readonly CommandClass[], transport: CqrsTransport): void {
    const list = Array.isArray(command)
      ? (command as readonly CommandClass[])
      : [command as CommandClass];
    // Every class is checked first, so a wrong one routes none of the list.
    this.bus.routeAll(list, transport);
  }

  async send<R>(command: CommandDto<R>): Promise<R> {
    return (await this.bus.dispatch(command)) as R;
  }

  receive(command: AnyClass, data: unknown, received: CqrsReceived = {}): Promise<unknown> {
    return this.bus.receive(command, data, received);
  }

  has(command: AnyClass): boolean {
    return this.bus.has(command);
  }

  isRouted(command: AnyClass): boolean {
    return this.bus.isRouted(command);
  }

  $testReset(): void {
    this.bus.$testReset();
  }
}

/** The commands of the process. */
export const commands: CommandPool = new CommandPoolImpl();

/**
 * The bus of the commands, for the lifecycle.
 * @internal
 */
export const commandBus: CqrsBus = (commands as CommandPoolImpl).bus;

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.cqrs.commands', () => {
  commands.$testReset();
});
