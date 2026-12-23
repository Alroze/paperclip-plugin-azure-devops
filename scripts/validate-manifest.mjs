import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// Prefer the host's own validator (it knows connectors); fall back to the published package.
const hostShared = (process.env.PLUGIN_SDK_DIR ?? "/home/paperclip/projects/paperclip-worktrees/plugin-host-extensions/packages/plugins/sdk").replace(/plugins\/sdk$|plugin-sdk$/, () => "shared");
const useHost = fs.existsSync(`${hostShared}/dist/validators/plugin.js`);
const sharedDir = useHost ? hostShared : "../node_modules/@paperclipai/shared";
console.log(`validating with ${sharedDir}`);
const { pluginManifestV1Schema } = require(`${sharedDir}/dist/validators/plugin.js`);
const manifest = JSON.parse(fs.readFileSync("manifest.json", "utf8"));
// The published @paperclipai/shared 2026.1012.0 predates these host capabilities and rejects them. Only for that
// validator, hold back exactly these names; every other name is still checked, and the host validator sees all of them.
// manifest.json is not changed. Drop entries once the published package knows them.
const UNPUBLISHED_CAPABILITIES = new Set(["connectors.provide", "connections.credentials.read", "git.credentials.provide", "git.pull-requests.resolve"]);
const parsed = pluginManifestV1Schema.parse(useHost ? manifest : { ...manifest, capabilities: manifest.capabilities?.filter((c) => !UNPUBLISHED_CAPABILITIES.has(c)) });
if (parsed.id !== "mzaferyahsi.azure-devops") throw new Error("Unexpected plugin id");
if (!fs.existsSync(`${parsed.database.migrationsDir}/001_init.sql`)) throw new Error("Missing 001_init.sql");
console.log(`Manifest valid against the installed Paperclip validator (${parsed.tools?.length ?? 0} tools)`);
