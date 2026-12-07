import { defineConfig } from 'vitest/config';

// Opt-in: runs the real flow against a SonarQube server (see test/live/live.test.ts).
export default defineConfig({
  test: {
    include: ['test/live/**/*.test.ts'],
    environment: 'node',
    // Per test: the longest one runs about ten analyses of the sample (under 2 minutes). Run the suite
    // with a hard kill around it as well: timeout -k 30 900 node node_modules/vitest/vitest.mjs run --config vitest.live.config.mts
    testTimeout: 600_000,
    hookTimeout: 120_000,
  },
});
