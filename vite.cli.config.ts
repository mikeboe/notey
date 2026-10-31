import { chmodSync } from "node:fs";
import { defineConfig } from "vite";
import pkg from "./package.json" with { type: "json" };

// Bundles the CLI / MCP server (cli/main.ts) into one dependency-free Node script.
export default defineConfig({
  build: {
    ssr: "cli/main.ts",
    outDir: "dist-cli",
    emptyOutDir: true,
    target: "node20",
    minify: false,
    rolldownOptions: {
      output: { entryFileNames: "notey.mjs", banner: "#!/usr/bin/env node" },
    },
  },
  ssr: { noExternal: true, target: "node" },
  define: { __NOTEY_VERSION__: JSON.stringify(pkg.version) },
  plugins: [{ name: "chmod", closeBundle: () => chmodSync("dist-cli/notey.mjs", 0o755) }],
});
