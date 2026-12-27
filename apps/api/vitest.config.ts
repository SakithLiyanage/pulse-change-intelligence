import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
    pool: 'forks',
    // Embedded Postgres is WebAssembly: --liftoff-only skips the memory-hungry optimizing compiler.
    execArgv: ['--liftoff-only'],
    maxWorkers: 1,
    fileParallelism: false,
  },
});
