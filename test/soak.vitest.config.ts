import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['test/soak/**/*.spec.ts'],
    fileParallelism: false,
    testTimeout: 8 * 24 * 3600 * 1000,
    hookTimeout: 60000,
  },
});
