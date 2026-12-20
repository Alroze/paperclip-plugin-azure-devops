import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
// Prefer the host's own validator (it knows connectors); fall back to the published package.
const hostShared = (process.env.PLUGIN_SDK_DIR ?? "/home/paperclip/projects/paperclip-worktrees/plugin-host-extensions/packages/plugins/sdk").replace(/plugins\/sdk$|plugin-sdk$/, () => "shared");
const sharedDir = fs.existsSync(`${hostShared}/dist/validators/plugin.js`) ? hostShared : "../node_modules/@paperclipai/shared";
console.log(`validating with ${sharedDir}`);
const { pluginManifestV1Schema } = require(`${sharedDir}/dist/validators/plugin.js`);
const parsed = pluginManifestV1Schema.parse(JSON.parse(fs.readFileSync("manifest.json", "utf8")));
if (parsed.id !== "mzaferyahsi.azure-devops") throw new Error("Unexpected plugin id");
if (!fs.existsSync(`${parsed.database.migrationsDir}/001_init.sql`)) throw new Error("Missing 001_init.sql");
console.log(`Manifest valid against the installed Paperclip validator (${parsed.tools?.length ?? 0} tools)`);
