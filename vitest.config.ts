import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'], // not the compiled copies in dist/, which ran every test twice
    hookTimeout: 30_000, // each file starts its own database; 10s isn't always enough on a busy computer
    setupFiles: ['./src/test-setup.ts'],
  },
});
