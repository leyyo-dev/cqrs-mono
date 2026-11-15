import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';

describe('[3.1] package', () => {
  test('[3.1.1] loads', async () => {
    assert.notEqual(await import('@leyyo/cqrs'), undefined);
  });
});
