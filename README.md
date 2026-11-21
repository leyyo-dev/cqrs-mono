<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
 ░███████  ░████████░██░████░███████
░██    ░██░██    ░██░███   ░██
░██       ░██    ░██░██     ░███████
░██    ░██░██   ░███░██           ░██
 ░███████  ░█████░██░██     ░███████
                 ░██
                 ░██

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 monorepo

🟦 typescript

🟥 x-monorepo

# @leyyo/cqrs-mono

Commands and queries of the Leyyo platform: one handler each, sent in the process or through a
transport to another service (a job queue, HTTP). Moved here from leyyo/app-mono
(`@leyyo/app-cqrs`) on 2026-11-14. Each workspace versions on its own.

| Workspace | Folder             | Package             | What it is                                                                                                                                                   |
| --------- | ------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| base      | `workspaces/base`  | `@leyyo/cqrs`       | `@Command` / `@Query` DTOs, one handler each, `commands.send` / `queries.ask` validated, logged, counted and traced; routes to transports (`x-be-component`) |
| queue     | `workspaces/queue` | `@leyyo/cqrs-queue` | commands through a job queue of `@leyyo/queue`: `cqrsQueue` (send), `cqrsQueueWorker` (handle) (`x-be-component`)                                            |
| http      | `workspaces/http`  | `@leyyo/cqrs-http`  | commands and queries over HTTP: `cqrsHttp` (send, through `@leyyo/http`), `cqrsHttpReceiver` (handle, on `@leyyo/server`) (`x-be-component`)                 |

```ts
// The sending service: the classes come from the handling service's {name}-contracts package.
commands.route(ShipOrder, cqrsQueue('orders.ship-order'));
commands.route(CreateOrder, cqrsHttp('orders'));
const jobId = await commands.send(shipOrder);
const orderId = await commands.send(createOrder);

// The handling service: its handlers, and the transports that reach them.
cqrsQueueWorker(ShipOrder, 'orders.ship-order');
cqrsHttpReceiver.serve({ commands: [CreateOrder] }, { authorize: (call, ctx) => isCaller(ctx) });
```

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
