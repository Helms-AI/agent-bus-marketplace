import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./test/web/setup.ts'],
    include: ['test/**/*.test.{ts,tsx}'],
    coverage: {
      include: ['shared/**/*.ts', 'worker/src/**/*.ts', 'web/src/**/*.{ts,tsx}'],
      reporter: ['json-summary', 'text-summary'],
    },
  },
});
