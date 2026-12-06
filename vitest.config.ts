import { resolve } from 'path';
import { defineConfig } from 'vitest/config';

// Kept apart from vite.config.ts so tests don't load the extension build plugins.
export default defineConfig({
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'mcp-host/**/*.test.ts'],
  },
});
