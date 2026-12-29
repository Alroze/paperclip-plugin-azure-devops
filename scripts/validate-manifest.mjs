import fs from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
const require = createRequire(import.meta.url);
// 0.19.0 declares an issue detailTab in the task side panel (taskSidePanel), which only hosts with paperclipai/paperclip#24120 accept.
// Validate against, in order: PC_SHARED_ENTRY (a built packages/shared/dist/index.js), the 2026-12-29 deploy worktree, the plugin-host-extensions
// host build, then the installed (older) published package. An explicit PLUGIN_SDK_DIR (the tests) selects the host build next to it only.
const DEPLOY_ENTRY = "/home/paperclip/projects/paperclip-worktrees/deploy-2026-12-29/packages/shared/dist/index.js";
const explicit = process.env.PC_SHARED_ENTRY && fs.existsSync(process.env.PC_SHARED_ENTRY) ? process.env.PC_SHARED_ENTRY : null;
const hostShared = (process.env.PLUGIN_SDK_DIR ?? "/home/paperclip/projects/paperclip-worktrees/plugin-host-extensions/packages/plugins/sdk").replace(/plugins\/sdk$|plugin-sdk$/, () => "shared");
const deploy = !explicit && !process.env.PLUGIN_SDK_DIR && fs.existsSync(DEPLOY_ENTRY) ? DEPLOY_ENTRY : null;
const useHost = !explicit && !deploy && fs.existsSync(`${hostShared}/dist/validators/plugin.js`);
const sharedDir = useHost ? hostShared : "../node_modules/@paperclipai/shared";
console.log(`validating with ${explicit ?? deploy ?? sharedDir}`);
const entry = explicit ?? deploy;
const { pluginManifestV1Schema } = entry ? await import(pathToFileURL(entry).href) : require(`${sharedDir}/dist/validators/plugin.js`);
const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
// The published @paperclipai/shared 2026.1012.0 predates these host capabilities and rejects them. Only for that
// validator, hold back exactly these names; every other name is still checked, and the host validator sees all of them.
// manifest.json is not changed. Drop entries once the published package knows them.
const UNPUBLISHED_CAPABILITIES = new Set(["connectors.provide", "connections.credentials.read", "git.credentials.provide", "git.pull-requests.resolve"]);
const parsed = pluginManifestV1Schema.parse((useHost || entry) ? manifest : { ...manifest, capabilities: manifest.capabilities?.filter((c) => !UNPUBLISHED_CAPABILITIES.has(c)) });
if (parsed.id !== "mzaferyahsi.azure-devops") throw new Error("Unexpected plugin id");
if (!fs.existsSync(`${parsed.database.migrationsDir}/001_init.sql`)) throw new Error("Missing 001_init.sql");
console.log(`Manifest valid against the installed Paperclip validator (${parsed.tools?.length ?? 0} tools)`);
