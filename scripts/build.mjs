import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const outDir = path.join(root, "dist");
await mkdir(outDir, { recursive: true });

const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  external: ["ws", "zod", "@modelcontextprotocol/sdk/*"],
  banner: {
    js: "#!/usr/bin/env node",
  },
};

await build({
  ...common,
  entryPoints: [path.join(root, "src/remote/workbench-cli.ts")],
  outfile: path.join(outDir, "workbench-cli.mjs"),
});

await build({
  ...common,
  entryPoints: [path.join(root, "src/remote/workbench-dispatch-mcp-main.ts")],
  outfile: path.join(outDir, "workbench-dispatch-mcp.mjs"),
});

await build({
  ...common,
  entryPoints: [path.join(root, "src/remote/artifact-watcher-daemon.ts")],
  outfile: path.join(outDir, "artifact-watcher-daemon.mjs"),
});

await Promise.all([
  chmod(path.join(outDir, "workbench-cli.mjs"), 0o755),
  chmod(path.join(outDir, "workbench-dispatch-mcp.mjs"), 0o755),
  chmod(path.join(outDir, "artifact-watcher-daemon.mjs"), 0o755),
]);

console.log("Built dist/workbench-cli.mjs, dist/workbench-dispatch-mcp.mjs, and dist/artifact-watcher-daemon.mjs");
