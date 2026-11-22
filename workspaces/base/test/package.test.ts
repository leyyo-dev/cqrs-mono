import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';

describe('package', () => {
  test('[cqrs-t27] loads', async () => {
    assert.notEqual(await import('@leyyo/cqrs'), undefined);
  });
});
