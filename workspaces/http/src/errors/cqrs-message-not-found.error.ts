import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * A call of `/leyyo/cqrs` named a command or query this service does not serve over HTTP (not in
 * `cqrsHttpReceiver.serve(...)`); the 404 of the receiving side, revived on the sending side.
 */
@ErrorDef({
  message: 'No {{kind}} {{name}} is served here',
  fqn: FQN.of('CqrsMessageNotFoundError'),
})
export class CqrsMessageNotFoundError extends NotFoundError {}
