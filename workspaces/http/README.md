<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                                     ░██         ░██      ░██
                                     ░██         ░██      ░██
 ░███████  ░████████░██░████░███████ ░████████░████████░████████░████████
░██    ░██░██    ░██░███   ░██░██████░██    ░██  ░██      ░██   ░██    ░██
░██       ░██    ░██░██     ░███████ ░██    ░██  ░██      ░██   ░██    ░██
░██    ░██░██   ░███░██           ░██░██    ░██  ░██      ░██   ░███   ░██
 ░███████  ░█████░██░██     ░███████ ░██    ░██   ░████    ░████░██░█████
                 ░██                                            ░██
                 ░██                                            ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

# @leyyo/cqrs-http

Commands and queries of `@leyyo/cqrs` over HTTP: the sending service routes a class to another
service through an `HttpClient` of `@leyyo/http`, the handling service serves its local handlers
on the server of `@leyyo/server`.

```bash
npm install @leyyo/core @leyyo/common-http @leyyo/cqrs @leyyo/http @leyyo/server @leyyo/cqrs-http
```

## Sending

```ts
import { commands, queries } from '@leyyo/cqrs';
import { cqrsHttp } from '@leyyo/cqrs-http';
import { HttpClient } from '@leyyo/http';
import { CreateOrder, GetOrder } from '@leyyo/orders-contracts';

new HttpClient({
  name: 'orders',
  baseUrl: config.get(OrdersConfig).baseUrl,
  tokenProvider,
}).attach();
commands.route(CreateOrder, cqrsHttp('orders'));
queries.route(GetOrder, cqrsHttp('orders'));

const id = await commands.send(Object.assign(new CreateOrder(), { customerId })); // string
```

- Every call is validated here, then posted with its fields as JSON:
  `POST {baseUrl}/leyyo/cqrs/commands/CreateOrder`, `POST {baseUrl}/leyyo/cqrs/queries/GetOrder`.
  `cqrsHttp(client, path)` takes the client by its name in `httpClients` (found at the first
  call) or the client itself; `path` replaces `/leyyo/cqrs` when something in between serves it
  elsewhere.
- `send` and `ask` resolve with what the handler of the other service returned, read as JSON
  (dates are strings there).
- An error of the other side comes back as its class, revived by the client: `ConflictError`, a
  registered error class of the contracts package; the field rules refusing the data there is a
  422, `UnprocessableContentError`; a name the other side does not serve is
  `CqrsMessageNotFoundError` (404). A timeout or a network failure is the client's own error.
- The client sends the correlation id, the baggage and its token as for any request; a `POST` is
  never sent twice unless its `retry` says so.

## Handling

```ts
import { cqrsHttpReceiver } from '@leyyo/cqrs-http';
import { CreateOrder, GetOrder } from '@leyyo/orders-contracts';

cqrsHttpReceiver.serve({ commands: [CreateOrder], queries: [GetOrder] });
```

- Called at import, before the server is mounted, it makes the controller (once; later calls add
  classes) that serves `POST /leyyo/cqrs/commands/{Name}` and `POST /leyyo/cqrs/queries/{Name}`
  below the context path. Its FQN is in Leyyo's scope, so the server lets it under `/leyyo/`.
- Only the classes given are served; another name answers 404 `CqrsMessageNotFoundError`. Two
  classes of one name are `leyyo.cqrs.http.duplicate-name`.
- Every call runs the local handler through `commands.receive` / `queries.receive` (the field
  rules, the transaction, the log line, the metrics and the span of `@leyyo/cqrs`) in the context
  of the request (its correlation id, its caller) and answers 200 with what the handler returns
  (no body for nothing). Errors are answered as every error of the server.
- The endpoints are the service's own: protect them as its other routes (the gateway, the
  security middleware of the application).

## Tests

The tests run the sending and the handling side in one process, on `MemoryHttpProvider` of
`@leyyo/server` and `MemoryHttpClientProvider` of `@leyyo/http`, with two copies of each contract
class (one routed, one handled).
