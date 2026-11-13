import { DeveloperError, Fqn, testResets, type AnyClass, type HandlerContext } from '@leyyo/core';
import { Post, Status } from '@leyyo/common-http';
import { commands, queries } from '@leyyo/cqrs';
import { Controller, HTTP_REQUEST } from '@leyyo/server';
import { CQRS_HTTP_PATH } from './cqrs-http.ts';
import { CqrsMessageNotFoundError } from './errors/cqrs-message-not-found.error.ts';
import { FQN } from './fqn.ts';

/** The commands and queries a service serves over HTTP. */
export interface CqrsHttpServed {
  /** `@Command()` classes with a `@CommandHandler` here. */
  readonly commands?: readonly AnyClass[];
  /** `@Query()` classes with a `@QueryHandler` here. */
  readonly queries?: readonly AnyClass[];
}

/** The receiving side of `cqrsHttp`: the endpoints that run the local handlers. */
export interface CqrsHttpReceiver {
  /**
   * Serves the given commands and queries at `POST /leyyo/cqrs/commands/{Name}` and
   * `POST /leyyo/cqrs/queries/{Name}` below the context path, each run by its local handler
   * through `commands.receive` / `queries.receive` (the field rules, the transaction, the log
   * line, the metrics and the span of `@leyyo/cqrs`). The answer is what the handler returns, as
   * JSON with status 200; an error is answered as every error of the server, so the sending
   * client revives it. Only the classes given here are served; another name is 404
   * `CqrsMessageNotFoundError`. Call it at import, before the server is mounted; later calls add
   * classes. It gives the controller class (for `httpServer.mount({ controllers })` in tests).
   * @throws {DeveloperError} `leyyo.cqrs.http.duplicate-name` for two classes of one name.
   */
  serve(served: CqrsHttpServed): AnyClass;
  /** The controller, once `serve` made it. */
  readonly controller: AnyClass | undefined;
  /** Only for tests: forgets the served classes; the controller stays. */
  $testReset(): void;
}

/** Whether a call is a command or a query; for the path and the error. */
type Kind = 'command' | 'query';

class CqrsHttpReceiverImpl implements CqrsHttpReceiver {
  private readonly _served: Record<Kind, Map<string, AnyClass>> = {
    command: new Map(),
    query: new Map(),
  };
  private _controller: AnyClass | undefined;

  get controller(): AnyClass | undefined {
    return this._controller;
  }

  serve(served: CqrsHttpServed): AnyClass {
    this._add('command', served.commands ?? []);
    this._add('query', served.queries ?? []);
    this._controller ??= this._makeController();
    return this._controller;
  }

  /**
   * Runs one call of the controller with the local handler of the class its path names.
   * @throws {CqrsMessageNotFoundError} when the name is not served here.
   */
  run(kind: Kind, ctx: HandlerContext | undefined): Promise<unknown> {
    const request = ctx?.find(HTTP_REQUEST);
    if (request === undefined) {
      throw new DeveloperError('leyyo.cqrs.http.no-request', {
        target: 'CqrsController',
        hint: 'The endpoints of /leyyo/cqrs read the name from the path of the HTTP request; they run only as HTTP routes of @leyyo/server.',
        fix: `Send POST /leyyo/cqrs/${kind === 'command' ? 'commands' : 'queries'}/{Name} over HTTP (in a test: memory.inject({ method: 'POST', path })), or call ${kind === 'command' ? 'commands' : 'queries'}.receive(Class, data) directly.`,
      });
    }
    const name = request.params['name'] ?? '';
    const cls = this._served[kind].get(name);
    if (cls === undefined) {
      throw new CqrsMessageNotFoundError({ kind, name });
    }
    return kind === 'command'
      ? commands.receive(cls, request.body ?? {})
      : queries.receive(cls, request.body ?? {});
  }

  $testReset(): void {
    this._served.command.clear();
    this._served.query.clear();
  }

  /** Adds served classes of one kind by their names. */
  private _add(kind: Kind, classes: readonly AnyClass[]): void {
    const names = this._served[kind];
    for (const cls of classes) {
      const other = names.get(cls.name);
      if (other !== undefined && other !== cls) {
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
      names.set(cls.name, cls);
    }
  }

  /** The controller; made on the first `serve`, so importing the package opens no endpoint. */
  private _makeController(): AnyClass {
    const run = (kind: Kind, ctx: HandlerContext | undefined): Promise<unknown> =>
      this.run(kind, ctx);

    // Its FQN is in Leyyo's scope, so @leyyo/server serves it under /leyyo/.
    @Fqn(FQN.of('CqrsController'))
    @Controller({ path: CQRS_HTTP_PATH })
    class CqrsController {
      /** Runs a command with its local handler; answers what the handler returns. */
      @Post('/commands/:name')
      @Status(200)
      command(_input: unknown, ctx?: HandlerContext): Promise<unknown> {
        return run('command', ctx);
      }

      /** Answers a query with its local handler. */
      @Post('/queries/:name')
      @Status(200)
      query(_input: unknown, ctx?: HandlerContext): Promise<unknown> {
        return run('query', ctx);
      }
    }
    return CqrsController;
  }
}

/** The receiving side of the HTTP transport. */
export const cqrsHttpReceiver: CqrsHttpReceiver = new CqrsHttpReceiverImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.cqrs.http.receiver', () => {
  cqrsHttpReceiver.$testReset();
});
