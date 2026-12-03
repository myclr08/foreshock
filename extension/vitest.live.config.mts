import { defineConfig } from 'vitest/config';

// Opt-in: runs the real flow against a SonarQube server (see test/live/live.test.ts).
export default defineConfig({
  test: {
    include: ['test/live/**/*.test.ts'],
    environment: 'node',
    testTimeout: 1_800_000,
    hookTimeout: 600_000,
  },
});
