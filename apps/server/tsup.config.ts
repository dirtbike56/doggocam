import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm'],
  target: 'node22',
  clean: true,
  // Bundle workspace sources and npm deps. Node's node:sqlite module is loaded
  // through process.getBuiltinModule because the bundler strips the node: prefix.
  noExternal: [/.*/],
  // Bundled CJS deps (ws) require() node builtins; give ESM output a shim.
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
});
