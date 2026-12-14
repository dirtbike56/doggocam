import { defineConfig } from 'vitest/config';

// ONNX inference and SQLite-heavy tests share a small CPU budget with the
// other workspace packages; the default 5 s limit flakes under parallel load.
export default defineConfig({ test: { testTimeout: 30_000 } });
