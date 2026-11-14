import { Container, Lifecycle, Registry, type AnyClass } from '@leyyo/core';

/** A lifecycle of its own for the classes, with a fresh container and registry. */
export function lifecycleOf(classes: readonly AnyClass[]): Lifecycle {
  return new Lifecycle({ container: new Container({ classes }), registry: new Registry() });
}
