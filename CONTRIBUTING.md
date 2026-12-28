# Contributing

A Leyyo monorepo (the leyyo `mon` rules). Its packages live in `workspaces/<folder>` and share one
version; the root `workspaces` field lists them in build order. The developer tools (bump, commit,
publish, banner, generate) come from the global leyyo CLI (`npm i -g @leyyo/cli-runner`); nothing
a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry; it is a peer dependency of every package, and a dev
  dependency for its own tests.
- `@leyyo/cqrs` is a peer dependency of every transport, linked with `"*"` as a dev dependency.
  A transport builds on the base package of its area, a peer dependency from the registry:
  `@leyyo/queue` (leyyo/queue-mono) for `cqrs-queue`; `@leyyo/http`, `@leyyo/server` and
  `@leyyo/common-http` (leyyo/http-mono, leyyo/server-mono, leyyo/common-mono) for `cqrs-http`.
  The base creates its metrics through `metricFactory` of `@leyyo/core` (`inf.8`); it never
  depends on `@leyyo/app-infra` or imports it, not even in its tests (`testTool.infra()` of
  `@leyyo/core/testing`). The application imports `@leyyo/app-infra`, which plugs into the core.
- There is no `cqrs-contracts` and no `cqrs-types`: the packages share no runtime code but
  `@leyyo/cqrs`, linked inside the repository. The command and query classes of a service live in
  that service's own `{name}-contracts` package.
- Inside this repository packages resolve to their source through the `@leyyo/cqrs-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.
  Every Leyyo monorepo has its own condition, so packages of another one resolve to their `dist/`.

## Code

English, JSDoc on every export, `.ts` extensions in relative imports, `import type`, full
strictness, no `any`, standard TC39 decorators, `@leyyo/core` imported first. FQNs come from each
package's `src/leyyo/namespace.ts` (`FQN.of('X')`, prefix `leyyo.cqrs`), made with `leyyo g fqn leyyo.cqrs -w base`.

## Transports

A transport is a `CqrsTransport` of the base (`tech`, `canCarryQueries`, `send`) for the sending
side, and a receiving side that runs the local handler with `cqrsCommands.receive(Class, data)` /
`cqrsQueries.receive`. It never runs a handler itself, so the field rules, the transaction, the log
line, the metrics and the span of the base apply on both sides. A new transport is a workspace
`workspaces/{role}`, `@leyyo/cqrs-{role}` (the leyyo `mon` rule).

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, named by their id
  (`[cqrs-t12] ...`, numbers from `commands/next-id.cjs` of leyyo/common-mono).
- `describe`/`test` are imported from `vitest` (never `it`); assertions use `node:assert`
  (`import { strict as assert } from 'node:assert'`), and `testMatch` of `@leyyo/core/testing`
  where it has no form (`same`, `like`, `error`, `anyOf`, `text`, `someOf`). Never Vitest's
  `expect`; ESLint asks for `test` and for an assertion in every test.
- Test runs are quiet: test workers write nothing to stdout (`vitest.setup.ts`).
- Shared helpers come from `testTool` of `@leyyo/core/testing`: a lifecycle of its own
  (`lifecycle`), the errors a call throws or rejects with, `settle` and `envOf` for the server keys.
- A transport is tested with both sides in one process: two copies of a contract class, one
  routed and one handled (a class is never both). `cqrs-queue` runs on the memory queue of
  `@leyyo/queue/testing`, and against pg-boss on `ly-postgres` when `QUEUE_PGBOSS_HOST` (or
  `SQL_POSTGRES_HOST`) and `QUEUE_PGBOSS_PASSWORD` are set; `cqrs-http` on `MemoryHttpProvider`
  and `MemoryHttpClientProvider`.
- A run against the real servers is recorded in `docs/real-runs.json`: every suite gated on a
  server's keys says what it runs against (`vitestKit.useRealRun(...)` of `@leyyo/test/vitest`,
  first in its `describe`). Record with a full run, the server keys set and `LEYYO_REAL_RUNS=1`
  (`LEYYO_REAL_RUNS=1 npm test`), never with a filter (`-t`, one file): the line counts the tests
  that ran. Without the switch nothing is written.

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of each
package it changes and leaves the others as they are. Stage the files (`git add`), then
`leyyo commit "<message>"` raises the build number of the changed packages when needed
(`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook
(`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves the
version of a package that did not change.
