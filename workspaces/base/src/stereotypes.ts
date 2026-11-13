import { stereotypes } from '@leyyo/core';

declare module '@leyyo/core' {
  interface StereotypeMap {
    /** The one handler of a command class (`@CommandHandler`). */
    'command-handler': true;
    /** The one handler of a query class (`@QueryHandler`). */
    'query-handler': true;
  }
}

// The registry of stereotypes is global, and tests import the package again.
for (const sub of ['command', 'query']) {
  if (stereotypes.subsOf('dto')?.includes(sub) !== true) {
    stereotypes.defineSub('dto', sub);
  }
}
if (!stereotypes.has('command-handler')) {
  stereotypes.define('command-handler', {
    description: 'The one handler of a command class',
    suffix: 'handler',
    overrides: ['service', 'host'],
  });
}
if (!stereotypes.has('query-handler')) {
  stereotypes.define('query-handler', {
    description: 'The one handler of a query class',
    suffix: 'handler',
    overrides: ['service', 'host'],
  });
}
