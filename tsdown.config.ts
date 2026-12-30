import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: { main: 'src/main.ts' },
  outDir: 'dist',
  format: 'esm',
  platform: 'node',
  target: 'node24',
  clean: false,
  dts: false,
  minify: true,
  outExtensions: () => ({ js: '.mjs' }),
  outputOptions: {
    codeSplitting: false,
  },
  deps: {
    // Installed external plugins run without node_modules; inline all runtime deps.
    alwaysBundle: [/^@acidify\//, /^@ai-sdk\//, /^ai$/, /^zod/, /.+/],
    neverBundle: [/^node:/],
    onlyBundle: false,
  },
});
