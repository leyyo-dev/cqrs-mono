import { describe, expect, it } from 'vitest';

describe('[3.1] package', () => {
  it('[3.1.1] loads', async () => {
    await expect(import('@leyyo/cqrs')).resolves.toBeDefined();
  });
});
