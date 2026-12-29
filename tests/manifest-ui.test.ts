// The 0.19.0 UI declarations: the side panel tab and its availability route, the left-menu link and page, and exactly two new capabilities.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ISSUE_AVAILABLE_ROUTE_KEY } from '../src/worker.ts';

const m = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const slot = (id: string) => m.ui.slots.find((s: { id: string }) => s.id === id);

test('the issue tab opts into the task side panel through a board route scoped to the issue', () => {
  const tab = slot('ado-issue-tab');
  assert.deepEqual(tab.entityTypes, ['issue']);
  assert.equal(tab.taskSidePanel.launcherLabel, 'Azure DevOps');
  const route = m.apiRoutes.find((r: { path: string; method: string }) => r.path === tab.taskSidePanel.availabilityPath && r.method === 'GET');
  assert.equal(route.routeKey, ISSUE_AVAILABLE_ROUTE_KEY);
  assert.equal(route.auth, 'board'); assert.deepEqual(route.companyResolution, { from: 'issue', param: 'entityId' });
  assert.ok(m.apiRoutes.some((r: { routeKey: string; auth: string }) => r.routeKey === 'git-credentials' && r.auth === 'agent'), 'the existing route stays');
});

test('the header strip is gone, the sidebar link and page exist and the page does not collide with the settings page', () => {
  assert.equal(slot('ado-issue-view'), undefined);
  assert.equal(slot('ado-sidebar').type, 'sidebar');
  const page = slot('ado-work-page');
  assert.equal(page.type, 'page'); assert.equal(page.routePath, 'azure-devops-work');
  assert.notEqual(page.routePath, slot('ado-settings').routePath);
});

test('only the sidebar and page capabilities are new in 0.19.0', () => {
  for (const c of ['ui.sidebar.register', 'ui.page.register']) assert.ok(m.capabilities.includes(c), c);
  assert.equal(m.capabilities.length, 31);
  assert.equal(m.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
});
