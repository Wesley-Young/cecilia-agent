import { defineConfig } from 'tsdown';

const sharedConfig = {
  outDir: 'dist',
  format: 'esm' as const,
  platform: 'node' as const,
  target: 'node24' as const,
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
    onlyBundle: false as const,
  },
};

export default defineConfig([
  {
    ...sharedConfig,
    entry: { main: 'src/main.ts' },
  },
  {
    ...sharedConfig,
    entry: { 'mcp-bridge': 'src/main/acp/mcp-stdio-bridge.ts' },
  },
]);
