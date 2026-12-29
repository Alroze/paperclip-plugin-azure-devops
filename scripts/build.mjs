import { build } from "esbuild";
import { mkdir, readFile } from "node:fs/promises";

const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
await mkdir("dist/ui", { recursive: true });
await build({
  stdin: { contents: `export default ${JSON.stringify(manifest)};`, resolveDir: process.cwd(), sourcefile: "manifest.generated.js", loader: "js" },
  bundle: true, platform: "node", format: "esm", outfile: "dist/manifest.js", target: "node24", sourcemap: false,
});
// The connector RPC (listConnectorTools, per-call connection) lives in the host's plugin SDK, newer than the published 2026.1012.0 this plugin is typed
// against. When PLUGIN_SDK_DIR points at a host SDK build (default: the installed host), the worker bundles that one.
import { existsSync } from "node:fs";
// Order: PLUGIN_SDK_DIR, the 2026-12-29 deploy worktree (the live host build), then the older plugin-host-extensions worktree.
const sdkCandidates = [process.env.PLUGIN_SDK_DIR, "/home/paperclip/projects/paperclip-worktrees/deploy-2026-12-29/packages/plugins/sdk", "/home/paperclip/projects/paperclip-worktrees/plugin-host-extensions/packages/plugins/sdk"];
const sdkDir = sdkCandidates.find((d) => d && existsSync(`${d}/dist/index.js`)) ?? sdkCandidates[0] ?? sdkCandidates[1];
const sdkEntry = `${sdkDir}/dist/index.js`;
const alias = existsSync(sdkEntry) ? { "@paperclipai/plugin-sdk": sdkEntry } : {};
console.log(existsSync(sdkEntry) ? `worker bundles the host plugin SDK: ${sdkDir}` : "host plugin SDK not found: the worker bundles the published SDK, which has no connector support");
await build({ entryPoints: ["src/worker.ts"], bundle: true, platform: "node", format: "esm", outfile: "dist/worker.js", target: "node24", sourcemap: false, alias });
await build({
  entryPoints: ["src/ui/index.tsx"], bundle: true, platform: "browser", format: "esm", outfile: "dist/ui/index.js", target: "es2022", jsx: "automatic",
  external: ["react", "react-dom", "react/jsx-runtime"],
});
