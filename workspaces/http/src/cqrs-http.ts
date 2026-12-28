import type { CqrsCall, CqrsTransport } from '@leyyo/cqrs';
import { httpClients, type HttpClient } from '@leyyo/http';

/** The path of the receiving side below the service's context path. */
export const CQRS_HTTP_PATH = '/leyyo/cqrs';

/** The client of the other service: its name in `httpClients`, or the client itself. */
export type CqrsHttpClient = string | HttpClient;

/** Posts every command or query routed to it to the service behind one client. */
class CqrsHttpTransport implements CqrsTransport {
  readonly tech = 'http';
  readonly canCarryQueries = true;
  private readonly _client: CqrsHttpClient;
  private readonly _path: string;

  constructor(client: CqrsHttpClient, path: string) {
    this._client = client;
    this._path = path.endsWith('/') ? path.slice(0, -1) : path;
  }

  async send(message: object, call: CqrsCall): Promise<unknown> {
    // Found at the first call, so the client may be attached after the route is written.
    const client = typeof this._client === 'string' ? httpClients.get(this._client) : this._client;
    const kind = call.isQuery ? 'queries' : 'commands';
    const response = await client.post(`${this._path}/${kind}/${call.name}`, message);
    return response.body;
  }
}

/**
 * The transport of commands and queries over HTTP: `cqrsCommands.route(CreateOrder,
 * cqrsHttp('orders'))` posts every `CreateOrder` sent, its fields as JSON, to
 * `POST {baseUrl}/leyyo/cqrs/commands/CreateOrder` through the `HttpClient` attached as `orders`
 * (or the client given), and `send` resolves with what the handler of the other service returned
 * (`cqrsQueries.ask` alike, at `/leyyo/cqrs/queries/{Name}`). The answer comes back as JSON: dates
 * are strings there. An error of the other side comes back as its class, revived by the client
 * (`ConflictError`, a class of the contracts package; the field rules refusing it on that side
 * is a 422, `ValidationError` with the refused fields as its items); a timeout or a network failure is the client's own
 * error. The client sends the correlation id and its token as for
 * any request. `path` replaces `/leyyo/cqrs` when something in between (a gateway) serves it
 * elsewhere.
 */
export function cqrsHttp(client: CqrsHttpClient, path: string = CQRS_HTTP_PATH): CqrsTransport {
  return new CqrsHttpTransport(client, path);
}
