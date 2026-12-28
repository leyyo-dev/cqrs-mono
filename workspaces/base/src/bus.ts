import {
  BaseError,
  DeveloperError,
  logger,
  parseInput,
  registry,
  tracing,
  ValidationError,
  type AnyClass,
  type Container,
  type DecoratorRef,
  type Logger,
} from '@leyyo/core';
import { cqrsMetrics, type CqrsKind, type CqrsResult } from './metrics.ts';
import { FQN } from './leyyo/namespace.ts';

/** The options of a handler decorator as stored. */
export interface HandlerEntryOptions {
  /** The command or query class it handles. */
  readonly message: AnyClass;
  /** Whether it runs inside the transaction of `cqrsCommands.configure`; only for commands. */
  readonly transaction?: boolean;
}

/** Runs the work of a command inside a transaction of the application. */
export type CommandTransaction = <R>(work: () => Promise<R>) => Promise<R>;

/** One call a transport carries: the name of its class and whether it is a query. */
export interface CqrsCall {
  /** The class name of the command or query (`CreateOrder`), the same in both services. */
  readonly name: string;
  /** Whether it is a query, which waits for its answer; a command otherwise. */
  readonly isQuery: boolean;
}

/**
 * Carries the commands (and queries) of the classes routed to it to the service that handles
 * them: `cqrsCommands.route(CreateOrder, cqrsQueue('orders.create-order'))`. The bus validates the
 * message first; the transport sends it and resolves with what comes back (the handler's result,
 * or a receipt such as the id of a job).
 */
export interface CqrsTransport {
  /** What carries the calls, for the log line: `queue`, `http`. */
  readonly tech: string;
  /** Whether it carries queries too; a queue carries only commands, since no answer comes back. */
  readonly canCarryQueries: boolean;
  /** Sends one validated message; its own errors (and the ones that came back) are thrown. */
  send(message: object, call: CqrsCall): Promise<unknown>;
}

/**
 * What came with a message received from a transport, beside its fields: the handler gets it as
 * the second argument of `execute` (`{}` for a message sent in the same process).
 */
export interface CqrsReceived {
  /**
   * The version of the data's schema the sender wrote (the `dataVersion` of a job). The fields
   * are validated with the current class before the handler runs, so an older version that no
   * longer passes its rules fails there; the handler can read it to treat an older shape.
   */
  readonly dataVersion?: number;
  /**
   * Aborted when the call that brought the message ends early: the caller left (HTTP), the time
   * of the job ran out or its lease was lost (a queue). A stop of the server or the worker does not
   * abort it, so a deploy cuts no payment in flight. The same signal as `callSignal.signal` of
   * `@leyyo/core`, which an outgoing call takes by itself; `undefined` for a message sent in the
   * process.
   */
  readonly signal?: AbortSignal;
}

/** What a bus is about: its kind and the decorators of its messages and handlers. */
export interface BusSpec {
  readonly kind: CqrsKind;
  /** `@CqrsCommand` or `@CqrsQuery`. */
  readonly messageDef: () => DecoratorRef;
  /** `@CqrsCommandHandler` or `@CqrsQueryHandler`. */
  readonly handlerDef: () => DecoratorRef;
  /** The level of the line of a handled call: `info` for commands, `debug` for queries. */
  readonly level: 'info' | 'debug';
}

/** A handler instance; its `execute` is checked at mount. */
interface Executor {
  execute(message: unknown, received: CqrsReceived): unknown;
}

/** The handler of one message class, ready to run. */
interface Route {
  readonly name: string;
  readonly handler: string;
  readonly instance: Executor;
  readonly isTransactional: boolean;
}

/** Where one call goes: the local handler, or the transport of a routed class. */
type Target =
  | { readonly route: Route; readonly transport?: undefined; readonly received?: CqrsReceived }
  | { readonly route?: undefined; readonly transport: CqrsTransport };

/**
 * The bus of one kind (commands or queries): finds the one handler of every message at start and
 * runs a call through validation, the handler (inside the transaction when asked), a log line,
 * the metrics and a trace span. `cqrsCommands` and `cqrsQueries` are its two instances.
 */
export class CqrsBus {
  private readonly _spec: BusSpec;
  private readonly _log: Logger;
  private readonly _routes = new Map<AnyClass, Route>();
  private readonly _transports = new Map<AnyClass, CqrsTransport>();
  // Message classes of earlier tests, left out of the `no-handler` check after `$testReset`.
  private readonly _forgotten = new WeakSet<AnyClass>();
  private _transaction: CommandTransaction | undefined;
  private _isMounted = false;
  /**
   * Set while the application starts and the handlers are not mounted yet: a message received from
   * a transport (a queue's worker that started at bootstrap) waits for it instead of failing.
   */
  private _starting: { readonly promise: Promise<void>; readonly open: () => void } | undefined;

  constructor(spec: BusSpec) {
    this._spec = spec;
    this._log = logger.named(FQN.of('CqrsBus'));
  }

  /** Whether the class has a handler; `false` before the application starts. */
  has(message: AnyClass): boolean {
    return this._routes.has(message);
  }

  /** Whether the class is routed to a transport. */
  isRouted(message: AnyClass): boolean {
    return this._transports.has(message);
  }

  /**
   * Sends the calls of a message class through a transport instead of a local handler.
   * @throws {DeveloperError} `leyyo.cqrs.not-a-message`, `leyyo.cqrs.duplicate-route`,
   * `leyyo.cqrs.transport-kind`.
   */
  route(message: AnyClass, transport: CqrsTransport): void {
    this.routeAll([message], transport);
  }

  /**
   * Routes every class of a list, all or none: each is checked first, a class given twice too.
   * @throws {DeveloperError} `leyyo.cqrs.not-a-message`, `leyyo.cqrs.duplicate-route`,
   * `leyyo.cqrs.transport-kind`.
   */
  routeAll(messages: readonly AnyClass[], transport: CqrsTransport): void {
    const seen = new Map<AnyClass, CqrsTransport>();
    for (const message of messages) {
      this._check(message, transport, seen.get(message) ?? this._transports.get(message));
      seen.set(message, transport);
    }
    for (const message of messages) {
      this._transports.set(message, transport);
    }
  }

  /** Refuses a class that is no message, a query on a transport without answers, a second route. */
  private _check(
    message: AnyClass,
    transport: CqrsTransport,
    other: CqrsTransport | undefined,
  ): void {
    const { kind } = this._spec;
    const decorator = this._decorator();
    if (registry.decoratorsOf(message, { def: this._spec.messageDef() }).length === 0) {
      throw new DeveloperError(
        'leyyo.cqrs.not-a-message',
        `${message.name} is routed, but it is not a ${kind} class`,
        {
          kind,
          message: message.name,
          hint: `Only a class marked @${decorator}() is routed; its fields are validated before it leaves.`,
          fix: `Put @${decorator}() on ${message.name}, or route the ${kind} class itself.`,
        },
      );
    }
    if (kind === 'query' && !transport.canCarryQueries) {
      throw new DeveloperError(
        'leyyo.cqrs.transport-kind',
        `The ${transport.tech} transport carries no queries`,
        {
          message: message.name,
          transport: transport.tech,
          hint: 'A query waits for its answer; a transport that answers only a receipt (a queue answers the id of a job) cannot carry one.',
          fix: `Route ${message.name} through a transport that answers, e.g. cqrsQueries.route(${message.name}, cqrsHttp('orders')).`,
        },
      );
    }
    if (other !== undefined) {
      throw new DeveloperError(
        'leyyo.cqrs.duplicate-route',
        `${message.name} is already routed to the ${other.tech} transport`,
        {
          kind,
          message: message.name,
          transports: [other.tech, transport.tech],
          hint: `A ${kind} goes one way, so every call reaches one handler.`,
          fix: `Keep one ${kind === 'command' ? 'cqrsCommands' : 'cqrsQueries'}.route(${message.name}, ...) call.`,
        },
      );
    }
  }

  /** The transaction of the transactional command handlers. */
  useTransaction(transaction: CommandTransaction | undefined): void {
    this._transaction = transaction;
  }

  /**
   * Finds the handler of every message among the classes of the container and creates them; the
   * lifecycle calls it at start, after the bootstrap hooks.
   * @throws {DeveloperError} `leyyo.cqrs.not-a-message`, `leyyo.cqrs.duplicate-handler`,
   * `leyyo.cqrs.no-execute`, `leyyo.cqrs.no-transaction`, `leyyo.cqrs.no-handler`.
   */
  mount(container: Container): void {
    const { kind } = this._spec;
    const messageDef = this._spec.messageDef();
    const handlerDef = this._spec.handlerDef();
    const owners = new Map<AnyClass, { cls: AnyClass; options: HandlerEntryOptions }>();
    for (const cls of container.classesBy(handlerDef)) {
      const [entry] = registry.decoratorsOf(cls, { def: handlerDef });
      const options = entry?.options as HandlerEntryOptions;
      const { message } = options;
      if (registry.decoratorsOf(message, { def: messageDef }).length === 0) {
        throw new DeveloperError(
          'leyyo.cqrs.not-a-message',
          `${cls.name} handles ${message.name}, which is not a ${kind} class`,
          {
            kind,
            handler: cls.name,
            message: message.name,
            hint: `A ${kind} handler takes a class marked @${this._decorator()}(); the mark makes it a DTO whose fields are validated.`,
            fix: `Put @${this._decorator()}() on ${message.name}, or give @${this._decorator()}Handler the right class.`,
          },
        );
      }
      const other = owners.get(message);
      if (other !== undefined) {
        throw new DeveloperError(
          'leyyo.cqrs.duplicate-handler',
          `${message.name} is handled by both ${other.cls.name} and ${cls.name}`,
          {
            kind,
            message: message.name,
            handlers: [other.cls.name, cls.name],
            hint: `A ${kind} has exactly one handler, so every call reaches one place.`,
            fix: `Keep one @${this._decorator()}Handler(${message.name}) class; move what the other does into it or into a ${kind} of its own.`,
          },
        );
      }
      const transport = this._transports.get(message);
      if (transport !== undefined) {
        throw new DeveloperError(
          'leyyo.cqrs.routed-and-handled',
          `${message.name} is routed to the ${transport.tech} transport and handled here by ${cls.name}`,
          {
            kind,
            message: message.name,
            handler: cls.name,
            transport: transport.tech,
            hint: `A ${kind} is handled in one place: here by its handler, or in another service through the transport it is routed to.`,
            fix: `Drop ${kind === 'command' ? 'cqrsCommands' : 'cqrsQueries'}.route(${message.name}, ...) to handle it here, or remove ${cls.name} from this service (the service that handles it keeps it).`,
          },
        );
      }
      if (typeof (cls.prototype as Partial<Executor>).execute !== 'function') {
        throw new DeveloperError('leyyo.cqrs.no-execute', `${cls.name} has no execute method`, {
          kind,
          handler: cls.name,
          hint: `A ${kind} handler runs its ${kind} in execute(${kind}).`,
          fix: `Add execute(${kind}: ${message.name}) to ${cls.name}.`,
        });
      }
      if (options.transaction === true && this._transaction === undefined) {
        throw new DeveloperError(
          'leyyo.cqrs.no-transaction',
          `${cls.name} asks for a transaction, but none is configured`,
          {
            handler: cls.name,
            hint: 'The package opens no transaction itself; the application tells it how, once.',
            fix: 'Call cqrsCommands.configure({ transaction: (work) => db.transaction(work) }) before the application starts, or drop { transaction: true }.',
          },
        );
      }
      owners.set(message, { cls, options });
    }
    const missing = registry
      .classesBy(messageDef)
      .filter((cls) => !owners.has(cls) && !this._transports.has(cls) && !this._forgotten.has(cls));
    if (missing.length > 0) {
      const names = missing.map((cls) => cls.name);
      throw new DeveloperError(
        'leyyo.cqrs.no-handler',
        `No handler for the ${kind} classes ${names.join(', ')}`,
        {
          kind,
          messages: names,
          hint: `A ${kind} has exactly one handler, here or in the service its transport reaches; without one, sending it could only fail.`,
          fix: `Add a handler for each:\n@${this._decorator()}Handler(${names[0] ?? ''})\nexport class ${names[0] ?? ''}Handler {\n  execute(${kind}: ${names[0] ?? ''}) { ... }\n}\nor route it to the service that handles it (${kind === 'command' ? 'cqrsCommands' : 'cqrsQueries'}.route(${names[0] ?? ''}, transport)), or delete the ${kind} classes nothing uses.`,
        },
      );
    }
    for (const [message, { cls, options }] of owners) {
      this._routes.set(message, {
        name: message.name,
        handler: cls.name,
        instance: container.get(cls) as Executor,
        isTransactional: options.transaction === true,
      });
    }
    this._isMounted = true;
    this._openGate();
  }

  /**
   * The application starts: until `mount` (or `unmount`, when the start fails), a message received
   * from a transport waits for its handler. The lifecycle calls it before the bootstrap hooks.
   */
  starting(): void {
    if (this._isMounted || this._starting !== undefined) {
      return;
    }
    let open: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    this._starting = { promise, open };
  }

  /** Forgets the handlers; the lifecycle calls it after the drain hooks (or after a hold ends). */
  unmount(): void {
    this._routes.clear();
    this._isMounted = false;
    this._openGate();
  }

  /** Lets the received messages that wait for the start go on. */
  private _openGate(): void {
    const starting = this._starting;
    this._starting = undefined;
    starting?.open();
  }

  /**
   * Runs one call: validates the message with the field rules of its class, then runs its handler
   * (inside the transaction when the handler asks for one) or hands it to the transport its class
   * is routed to; writes a log line, counts it and traces it.
   * @throws {DeveloperError} `leyyo.cqrs.unknown-message` for a message without a handler or a route.
   * @throws {ValidationError} when the message does not pass the field rules of its class.
   */
  dispatch(message: object): Promise<unknown> {
    const cls = (message as { constructor: AnyClass }).constructor;
    const route = this._routes.get(cls);
    if (route !== undefined) {
      return this._run(cls, message, { route });
    }
    const transport = this._transports.get(cls);
    if (transport !== undefined) {
      return this._run(cls, message, { transport });
    }
    return Promise.reject(this._unknown(cls, false));
  }

  /**
   * Runs a message that came from another service through a transport with its local handler:
   * `data` is its fields as they travelled, cast and validated with the field rules of the class;
   * `received` (its `dataVersion`) reaches the handler as the second argument of `execute`.
   * @throws {DeveloperError} `leyyo.cqrs.unknown-message` when the class has no local handler.
   * @throws {ValidationError} when the data does not pass the field rules of the class.
   */
  async receive(message: AnyClass, data: unknown, received: CqrsReceived = {}): Promise<unknown> {
    const starting = this._starting;
    if (starting !== undefined && !this._routes.has(message)) {
      // Taken before the handlers were mounted (a worker that starts at bootstrap): it waits.
      await starting.promise;
    }
    const route = this._routes.get(message);
    if (route === undefined) {
      throw this._unknown(message, true);
    }
    return this._run(message, data, { route, received });
  }

  /** Validates, runs the target, and writes the line, the metrics and the span of the call. */
  private async _run(cls: AnyClass, message: unknown, target: Target): Promise<unknown> {
    const { kind } = this._spec;
    const { name } = cls;
    const started = performance.now();
    const span = tracing.start(`${kind} ${name}`);
    const run = async (): Promise<unknown> => {
      const input = parseInput<object>(message, cls);
      if (target.transport !== undefined) {
        return target.transport.send(input, { name, isQuery: kind === 'query' });
      }
      const { route } = target;
      const work = (): Promise<unknown> =>
        Promise.resolve().then(() => route.instance.execute(input, target.received ?? {}));
      return route.isTransactional && this._transaction !== undefined
        ? this._transaction(work)
        : work();
    };
    const dataVersion = target.transport === undefined ? target.received?.dataVersion : undefined;
    const fields =
      target.transport === undefined
        ? {
            [kind]: name,
            handler: target.route.handler,
            ...(dataVersion === undefined ? {} : { dataVersion }),
          }
        : { [kind]: name, transport: target.transport.tech };
    try {
      const result = await (span === undefined ? run() : span.within(run));
      const seconds = (performance.now() - started) / 1000;
      tracing.end(span);
      cqrsMetrics.called(kind, name, 'ok', seconds);
      this._log[this._spec.level](
        `${kind} ${target.transport === undefined ? 'handled' : 'sent'}`,
        {
          ...fields,
          durationMs: seconds * 1000,
        },
      );
      return result;
    } catch (e) {
      const error = BaseError.cast(e);
      const seconds = (performance.now() - started) / 1000;
      const result: CqrsResult = error instanceof ValidationError ? 'invalid' : 'failed';
      tracing.end(span, error);
      cqrsMetrics.called(kind, name, result, seconds);
      // The error itself is logged once, by whoever handles it; here only its name.
      this._log[this._spec.level](`${kind} ${result}`, {
        ...fields,
        durationMs: seconds * 1000,
        error: error.name,
      });
      throw error;
    }
  }

  /**
   * Only for tests: forgets the handlers, the routes, the transaction and the message classes so
   * far.
   */
  $testReset(): void {
    this.unmount();
    this._starting = undefined;
    this._transports.clear();
    this._transaction = undefined;
    for (const cls of registry.classesBy(this._spec.messageDef())) {
      this._forgotten.add(cls);
    }
  }

  /** `CqrsCommand` or `CqrsQuery`. */
  private _decorator(): string {
    return this._spec.kind === 'command' ? 'CqrsCommand' : 'CqrsQuery';
  }

  /**
   * The error of a message the bus cannot send or receive; `isReceived` names `receive` (a message
   * that came through a transport) instead of `send` / `ask` in the text.
   */
  private _unknown(cls: AnyClass, isReceived: boolean): DeveloperError {
    const { kind } = this._spec;
    const bus = kind === 'command' ? 'cqrsCommands' : 'cqrsQueries';
    const call = isReceived
      ? `${bus}.receive`
      : kind === 'command'
        ? 'cqrsCommands.send'
        : 'cqrsQueries.ask';
    const name = typeof cls === 'function' ? cls.name : 'Object';
    const isMessage =
      typeof cls === 'function' &&
      registry.decoratorsOf(cls, { def: this._spec.messageDef() }).length > 0;
    return new DeveloperError(
      'leyyo.cqrs.unknown-message',
      `${call} got ${name}, which has no ${kind} handler`,
      {
        kind,
        message: name,
        hint: this._hint(call, isReceived),
        fix: this._fix(name, isReceived, isMessage),
      },
    );
  }

  /** The hint of the error of `_unknown`. */
  private _hint(call: string, isReceived: boolean): string {
    if (!this._isMounted) {
      return `The handlers are found when the application starts; ${call} works after lifecycle.start().`;
    }
    return isReceived
      ? `${call} takes a @${this._decorator()}() class that has a handler here; a routed class is received by the service that handles it.`
      : `${call} takes an instance of a @${this._decorator()}() class that has a handler or a route.`;
  }

  /** The fix of the error of `_unknown`. */
  private _fix(name: string, isReceived: boolean, isMessage: boolean): string {
    const { kind } = this._spec;
    if (!this._isMounted) {
      return isReceived
        ? `Take messages from the transport once the application has started (its worker or route starts with the lifecycle), not after it stopped.`
        : `Send it once the application has started (from a handler, a controller or an @OnReady hook), not at import or in a bootstrap hook.`;
    }
    if (isReceived) {
      return isMessage
        ? `Make the handler of ${name} visible to the container of the application, or send ${name} to the service that handles it.`
        : `Receive a @${this._decorator()}() class with a handler here, not a plain class.`;
    }
    return isMessage
      ? `Make the handler of ${name} visible to the container of the application, or route ${name} to the service that handles it.`
      : `Send an instance of a @${this._decorator()}() class with a handler (new ${kind === 'command' ? 'CreateOrder' : 'GetOrder'}() with its fields set), not a plain object.`;
  }
}
