import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Integration tests share one real database; run files one at a time
    // so they can't interfere with each other.
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
