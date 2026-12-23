import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = join(import.meta.dirname, '../scripts/validate-manifest.mjs');
const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '../manifest.json'), 'utf8'));
const unpublished = ['connectors.provide', 'connections.credentials.read', 'git.credentials.provide', 'git.pull-requests.resolve'];

// Runs the real script against a scratch manifest. Without `hostValidator` no host SDK exists, so the published package validates.
function validate(capabilities: string[], hostValidator?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'validate-manifest-'));
  try {
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, capabilities }));
    mkdirSync(join(dir, 'migrations'));
    writeFileSync(join(dir, 'migrations/001_init.sql'), '');
    if (hostValidator) {
      mkdirSync(join(dir, 'shared/dist/validators'), { recursive: true });
      writeFileSync(join(dir, 'shared/dist/validators/plugin.js'), hostValidator);
    }
    return spawnSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', env: { ...process.env, PLUGIN_SDK_DIR: join(dir, 'plugin-sdk') } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('published SDK path: the shipped manifest is valid', () => {
  for (const c of unpublished) assert.ok(manifest.capabilities.includes(c), c);
  const r = validate(manifest.capabilities);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /validating with \.\.\/node_modules\/@paperclipai\/shared/);
});

test('published SDK path: any other unknown capability still fails', () => {
  for (const unknown of ['nope.unknown', 'git.pull-requests.merge', 'connectors.provide.all']) {
    const r = validate([...manifest.capabilities, unknown]);
    assert.notEqual(r.status, 0, unknown);
    assert.match(r.stderr, /Invalid option/);
  }
});

// A stand-in host validator: CI has no host build. It only accepts the capability list exactly as written.
const stub = `exports.pluginManifestV1Schema = { parse(m) {
  if (JSON.stringify(m.capabilities) !== ${JSON.stringify(JSON.stringify(manifest.capabilities))}) throw new Error('stub host rejected capabilities');
  return m;
} };`;

test('host SDK path: the host validator gets every capability, and its refusal fails the check', () => {
  const ok = validate(manifest.capabilities, stub);
  assert.equal(ok.status, 0, ok.stderr);
  assert.doesNotMatch(ok.stdout, /node_modules/);
  const bad = validate([...manifest.capabilities, 'nope.unknown'], stub);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /stub host rejected capabilities/);
});
