import {
  DeveloperError,
  ForbiddenError,
  Fqn,
  lifecycleExtensions,
  permissionCheck,
  RawInput,
  RawOutput,
  registry,
  testResets,
  type AnyClass,
  type HandlerContext,
} from '@leyyo/core';
import { Post, Status } from '@leyyo/common-http';
import { CqrsCommand, cqrsCommands, cqrsQueries, CqrsQuery } from '@leyyo/cqrs';
import {
  Controller,
  HTTP_REQUEST,
  HTTP_RESPONSE,
  httpCall,
  httpMaintenance,
  RouteMaintenanceError,
} from '@leyyo/server';
import { CQRS_HTTP_PATH } from './cqrs-http.ts';
import { CqrsMessageNotFoundError } from './errors/cqrs-message-not-found.error.ts';
import { FQN } from './leyyo/namespace.ts';

/**
 * A served class: the `@CqrsCommand()` / `@CqrsQuery()` class itself, or the class with the permission
 * its caller needs besides `authorize` (`{ type: CancelOrder, permission: 'orders.cancel' }`).
 */
export type CqrsHttpServedClass =
  AnyClass | { readonly type: AnyClass; readonly permission: string };

/** The commands and queries a service serves over HTTP. */
export interface CqrsHttpServed {
  /** `@CqrsCommand()` classes with a `@CqrsCommandHandler` here. */
  readonly commands?: readonly CqrsHttpServedClass[];
  /** `@CqrsQuery()` classes with a `@CqrsQueryHandler` here. */
  readonly queries?: readonly CqrsHttpServedClass[];
}

/** One call of the receiving side, as `authorize` sees it. */
export interface CqrsHttpCall {
  readonly kind: 'command' | 'query';
  /** The class name in the path. */
  readonly name: string;
  /** The served class. */
  readonly type: AnyClass;
  /** The permission given for the class in `serve`, if any. */
  readonly permission: string | undefined;
}

/**
 * Decides whether the caller of the running HTTP call may run a served command or query, after
 * the middleware of the application (`pipeline.use(...)`) wrote the caller into the context:
 * `false` answers 403 `ForbiddenError`; throwing `UnauthorizedError` answers 401.
 */
export type CqrsHttpAuthorize = (
  call: CqrsHttpCall,
  ctx: HandlerContext,
) => boolean | Promise<boolean>;

/** Options of `cqrsHttpReceiver.serve`. */
export interface CqrsHttpServeOptions {
  /**
   * Required: runs before every call of the classes served with it. The endpoints change state,
   * so they are never open; a service that trusts every caller says so explicitly
   * (`authorize: () => true`).
   */
  readonly authorize: CqrsHttpAuthorize;
}

/** The receiving side of `cqrsHttp`: the endpoints that run the local handlers. */
export interface CqrsHttpReceiver {
  /**
   * Serves the given commands and queries at `POST /leyyo/cqrs/commands/{Name}` and
   * `POST /leyyo/cqrs/queries/{Name}` below the context path, each run by its local handler
   * through `cqrsCommands.receive` / `cqrsQueries.receive` (the field rules, the transaction, the log
   * line, the metrics and the span of `@leyyo/cqrs`). Before the handler, `options.authorize`
   * decides (`false` is 403 `ForbiddenError`), then the class's own `permission`, when given,
   * is asked of `permissionCheck` of `@leyyo/core` with no fallback (without a security hook it
   * is 403). The answer is what the handler returns, as JSON with status 200; an error is answered
   * as every error of the server, so the sending client revives it. Only the classes given here
   * are served; another name is 404 `CqrsMessageNotFoundError`. The routes follow the maintenance
   * commands of the hub as the application's own (`controller: 'CqrsController'`): 503
   * `RouteMaintenanceError` while they are off. Call it at import, before the server is mounted;
   * later calls add classes, each with the options it was served with. The start of the
   * application fails when a served class has no local handler. It gives the controller class
   * (for `httpServer.mount({ controllers })` in tests).
   * @throws {DeveloperError} `leyyo.cqrs.http.no-authorize` without `options.authorize`;
   * `leyyo.cqrs.http.not-a-message` for a class without `@CqrsCommand()` (commands) or `@CqrsQuery()`
   * (queries); `leyyo.cqrs.http.duplicate-name` for two classes of one name.
   */
  serve(served: CqrsHttpServed, options: CqrsHttpServeOptions): AnyClass;
  /** The controller, once `serve` made it. */
  readonly controller: AnyClass | undefined;
  /**
   * Fails when a served class has no local handler; the lifecycle calls it at start, after the
   * handlers of `@leyyo/cqrs` are found.
   * @throws {DeveloperError} `leyyo.cqrs.http.no-handler`.
   */
  checkHandlers(): void;
  /** Only for tests: forgets the served classes; the controller stays. */
  $testReset(): void;
}

/** Whether a call is a command or a query; for the path and the error. */
type Kind = 'command' | 'query';

/** A served class with what its calls are checked with. */
interface Served {
  readonly type: AnyClass;
  readonly permission: string | undefined;
  readonly authorize: CqrsHttpAuthorize;
}

/**
 * How the maintenance sees the routes: a controller of the application named `CqrsController`.
 * The controller itself has an FQN in Leyyo's scope (it is served under `/leyyo/`), which the
 * maintenance of `@leyyo/server` never turns off; these routes change state, so they do follow it.
 */
// eslint-disable-next-line @typescript-eslint/no-extraneous-class -- a name for the maintenance only, never created
const MAINTAINED_AS = class CqrsController {};

class CqrsHttpReceiverImpl implements CqrsHttpReceiver {
  private readonly _served: Record<Kind, Map<string, Served>> = {
    command: new Map(),
    query: new Map(),
  };
  private _controller: AnyClass | undefined;

  get controller(): AnyClass | undefined {
    return this._controller;
  }

  serve(served: CqrsHttpServed, options: CqrsHttpServeOptions): AnyClass {
    // A caller in plain JavaScript (or with a cast) may leave it out; the endpoints are never open.
    const authorize = (options as Partial<CqrsHttpServeOptions> | undefined)?.authorize;
    if (typeof authorize !== 'function') {
      throw new DeveloperError(
        'leyyo.cqrs.http.no-authorize',
        'cqrsHttpReceiver.serve(...) needs options.authorize',
        {
          hint: 'The endpoints of /leyyo/cqrs run commands that change state; whoever reaches the service could run them, so they are never served open.',
          fix: "cqrsHttpReceiver.serve({ commands: [CreateOrder] }, { authorize: (call, ctx) => ctx.find(AUTH_SCHEME) === 'jwt' }), with the caller written by the application's middleware (pipeline.use(registry.get(Authenticate))); only a service that trusts every caller writes authorize: () => true.",
        },
      );
    }
    const entries = {
      command: this._entriesOf('command', served.commands ?? [], authorize),
      query: this._entriesOf('query', served.queries ?? [], authorize),
    };
    this._add('command', entries.command);
    this._add('query', entries.query);
    this._controller ??= this._makeController();
    return this._controller;
  }

  checkHandlers(): void {
    for (const kind of ['command', 'query'] as const) {
      const pool = kind === 'command' ? cqrsCommands : cqrsQueries;
      const missing = [...this._served[kind].values()]
        .filter((s) => !pool.has(s.type))
        .map((s) => s.type.name);
      if (missing.length > 0) {
        throw new DeveloperError(
          'leyyo.cqrs.http.no-handler',
          `The ${kind} classes ${missing.join(', ')} are served over HTTP, but have no handler here`,
          {
            kind,
            messages: missing,
            hint: `A served ${kind} runs with its local handler; without one, every call of it could only fail.`,
            fix: `Add a @${kind === 'command' ? 'CqrsCommand' : 'CqrsQuery'}Handler(${missing[0] ?? ''}) class to the container of this service, or leave ${missing[0] ?? ''} out of cqrsHttpReceiver.serve(...) (a class routed to another service is served there).`,
          },
        );
      }
    }
  }

  /**
   * Runs one call of the controller with the local handler of the class its path names.
   * @throws {RouteMaintenanceError} while the routes are off for maintenance.
   * @throws {CqrsMessageNotFoundError} when the name is not served here.
   * @throws {ForbiddenError} when `authorize` or the class's permission refuses the caller.
   */
  async run(kind: Kind, ctx: HandlerContext | undefined): Promise<unknown> {
    const request = ctx?.find(HTTP_REQUEST);
    if (ctx === undefined || request === undefined) {
      throw new DeveloperError(
        'leyyo.cqrs.http.no-request',
        `The ${kind} endpoint of /leyyo/cqrs was called without an HTTP request`,
        {
          target: 'CqrsController',
          hint: 'The endpoints of /leyyo/cqrs read the name from the path of the HTTP request; they run only as HTTP routes of @leyyo/server.',
          fix: `Send POST /leyyo/cqrs/${kind === 'command' ? 'commands' : 'queries'}/{Name} over HTTP (in a test: memory.inject({ method: 'POST', path })), or call ${kind === 'command' ? 'commands' : 'queries'}.receive(Class, data) directly.`,
        },
      );
    }
    this._checkMaintenance(ctx);
    const name = request.params['name'] ?? '';
    const served = this._served[kind].get(name);
    if (served === undefined) {
      throw new CqrsMessageNotFoundError({ kind, name });
    }
    const { type, permission } = served;
    // Only `true` allows: an object such as `{ allowed: false }` is truthy too.
    const answer: unknown = await served.authorize({ kind, name, type, permission }, ctx);
    if (answer !== true) {
      throw new ForbiddenError({ kind, name });
    }
    if (
      permission !== undefined &&
      !permissionCheck.has(permission, undefined, { fallback: false })
    ) {
      throw new ForbiddenError({ kind, name, permission });
    }
    return kind === 'command'
      ? cqrsCommands.receive(type, request.body ?? {}, { signal: ctx.signal })
      : cqrsQueries.receive(type, request.body ?? {}, { signal: ctx.signal });
  }

  $testReset(): void {
    this._served.command.clear();
    this._served.query.clear();
  }

  /**
   * Fails the call while a maintenance command of the hub holds the routes off, as the server does
   * for the application's routes: 503 with `Retry-After` when the end is known.
   * @throws {RouteMaintenanceError}
   */
  private _checkMaintenance(ctx: HandlerContext): void {
    const route = httpCall.route;
    if (route === undefined) {
      return;
    }
    const held = httpMaintenance.find({ method: 'POST', path: route, owner: MAINTAINED_AS });
    if (held === undefined) {
      return;
    }
    if (held.until !== undefined) {
      const seconds = Math.max(0, Math.ceil((Date.parse(held.until) - Date.now()) / 1000));
      ctx.find(HTTP_RESPONSE)?.setHeader('Retry-After', String(seconds));
    }
    throw new RouteMaintenanceError({
      ...(held.reason === undefined ? {} : { reason: held.reason }),
      ...(held.until === undefined ? {} : { until: held.until }),
    });
  }

  /**
   * The served classes of one kind with their checks.
   * @throws {DeveloperError} `leyyo.cqrs.http.not-a-message` for a class without its decorator.
   */
  private _entriesOf(
    kind: Kind,
    classes: readonly CqrsHttpServedClass[],
    authorize: CqrsHttpAuthorize,
  ): Served[] {
    const def = registry.get(kind === 'command' ? CqrsCommand : CqrsQuery);
    const decorator = kind === 'command' ? 'CqrsCommand' : 'CqrsQuery';
    return classes.map((given) => {
      const { type, permission } =
        typeof given === 'function' ? { type: given, permission: undefined } : given;
      if (!registry.has(type, def)) {
        throw new DeveloperError(
          'leyyo.cqrs.http.not-a-message',
          `${type.name} is served over HTTP as a ${kind}, but it is not a ${kind} class`,
          {
            kind,
            message: type.name,
            hint: `Only a class marked @${decorator}() is served as a ${kind}; its fields are validated before its handler runs.`,
            fix: `Put @${decorator}() on ${type.name}, or serve it in the ${kind === 'command' ? 'queries' : 'commands'} list when it is a ${kind === 'command' ? 'query' : 'command'}.`,
          },
        );
      }
      return { type, permission, authorize };
    });
  }

  /** Adds served classes of one kind by their names. */
  private _add(kind: Kind, entries: readonly Served[]): void {
    const names = this._served[kind];
    for (const entry of entries) {
      const cls = entry.type;
      const other = names.get(cls.name);
      if (other !== undefined && other.type !== cls) {
        throw new DeveloperError(
          'leyyo.cqrs.http.duplicate-name',
          `Two ${kind} classes named ${cls.name} are served over HTTP`,
          {
            kind,
            name: cls.name,
            hint: `The path names a ${kind} by its class name (/leyyo/cqrs/${kind === 'command' ? 'commands' : 'queries'}/${cls.name}), so a name is served once.`,
            fix: `Rename one of the classes, or serve only one of them in cqrsHttpReceiver.serve(...).`,
          },
        );
      }
      names.set(cls.name, entry);
    }
  }

  /** The controller; made on the first `serve`, so importing the package opens no endpoint. */
  private _makeController(): AnyClass {
    const run = (kind: Kind, ctx: HandlerContext | undefined): Promise<unknown> =>
      this.run(kind, ctx);

    // Its FQN is in Leyyo's scope, so @leyyo/server serves it under /leyyo/; the maintenance
    // still holds its routes off (`run` asks it as for `MAINTAINED_AS`).
    @Fqn(FQN)
    @Controller({ path: CQRS_HTTP_PATH, hasOwnSecurity: true })
    class CqrsController {
      /** Runs a command with its local handler; answers what the handler returns. */
      @Post('/commands/:name')
      @Status(200)
      @RawInput()
      @RawOutput()
      command(_input: unknown, ctx?: HandlerContext): Promise<unknown> {
        return run('command', ctx);
      }

      /** Answers a query with its local handler. */
      @Post('/queries/:name')
      @Status(200)
      @RawInput()
      @RawOutput()
      query(_input: unknown, ctx?: HandlerContext): Promise<unknown> {
        return run('query', ctx);
      }
    }
    return CqrsController;
  }
}

/** The receiving side of the HTTP transport. */
export const cqrsHttpReceiver: CqrsHttpReceiver = new CqrsHttpReceiverImpl();

// At start, after the handlers of @leyyo/cqrs are found (its extension is added first, by the
// import above), every served class needs its local handler.
lifecycleExtensions.add({
  name: 'leyyo.cqrs.http.served',
  attach: () => {
    cqrsHttpReceiver.checkHandlers();
    return () => undefined;
  },
});

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.cqrs.http.receiver', () => {
  cqrsHttpReceiver.$testReset();
});
