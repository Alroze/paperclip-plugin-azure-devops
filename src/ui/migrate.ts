// Move agent tool access from the legacy implicit "Use Azure DevOps" connection to the new author/reviewer connections.
// Once `apps` is declared the host no longer offers the legacy connector, so profile entries that name the legacy tools (`<plugin>:<tool>`)
// stop matching anything. The plan below is computed from the live profiles every time, so running it again is safe and finishes what a failed run left.
import { ALL_PROFILE_KEY, PROFILE_KEYS } from './setup.ts';
import { PLUGIN_KEY, servesRole, type AdoConnection } from './connections.ts';
import type { Call } from './setupApi.ts';

const enc = encodeURIComponent;
export interface Entry { id?: string; selectorType: string; effect: string; applicationId?: string | null; connectionId?: string | null; catalogEntryId?: string | null; toolName?: string | null; riskLevel?: string | null; conditions?: Record<string, unknown> | null }
export interface ProfileLike { id: string; profileKey: string; name: string; entries?: Entry[]; bindings?: Array<{ targetType: string; targetId: string }> }

export const isLegacyEntry = (e: Entry, legacyConnectionIds: ReadonlySet<string>): boolean =>
  (e.selectorType === 'tool_name' && typeof e.toolName === 'string' && e.toolName.startsWith(`${PLUGIN_KEY}:`)) || (!!e.connectionId && legacyConnectionIds.has(e.connectionId));

/** Which new connections a managed profile should include. The plugin still enforces agent roles on every call; this only decides which identity's tools are visible. */
function wantedRoles(profileKey: string): Array<'author' | 'reviewer'> | null {
  if (profileKey === ALL_PROFILE_KEY) return ['author', 'reviewer'];
  if (profileKey === PROFILE_KEYS.author || profileKey === PROFILE_KEYS.operator) return ['author'];
  if (profileKey === PROFILE_KEYS.reviewer) return ['reviewer'];
  return null;
}

export type PlanState = 'ready' | 'blocked' | 'manual' | 'done';
export interface PlanItem { profileId: string; profileKey: string; name: string; state: PlanState; add: string[]; legacyEntries: number; reason: string }

export function planMigration(profiles: ProfileLike[], connections: AdoConnection[], legacyIds: ReadonlySet<string>): PlanItem[] {
  const byRole = (role: 'author' | 'reviewer') => connections.filter((c) => c.companyOwned && servesRole(c, role)).map((c) => c.id);
  const out: PlanItem[] = [];
  for (const p of profiles) {
    const entries = p.entries ?? [];
    const legacy = entries.filter((e) => isLegacyEntry(e, legacyIds)).length;
    if (!legacy) continue; // Nothing of the legacy connector in it: not ours to touch.
    const roles = wantedRoles(p.profileKey);
    const base = { profileId: p.id, profileKey: p.profileKey, name: p.name, legacyEntries: legacy };
    if (!roles) { out.push({ ...base, state: 'manual', add: [], reason: 'A profile you made yourself: choose which new connection it should include (Tools, Profiles). It is left as it is.' }); continue; }
    const missing = roles.filter((r) => byRole(r).length === 0);
    if (missing.length) { out.push({ ...base, state: 'blocked', add: [], reason: `Create the ${missing.join(' and ')} connection on the Connections page first.` }); continue; }
    const have = new Set(entries.filter((e) => e.selectorType === 'connection' && e.effect === 'include' && e.connectionId).map((e) => e.connectionId as string));
    out.push({ ...base, state: 'ready', add: roles.flatMap(byRole).filter((id) => !have.has(id)), reason: 'Include the new connection(s), then drop the legacy tool names.' });
  }
  return out;
}

const clean = (e: Entry): Entry => {
  const o: Entry = { selectorType: e.selectorType, effect: e.effect };
  for (const k of ['applicationId', 'connectionId', 'catalogEntryId', 'toolName', 'riskLevel', 'conditions'] as const) if (e[k] != null) (o as unknown as Record<string, unknown>)[k] = e[k];
  return o;
};

export interface MigrationResult { profileKey: string; name: string; outcome: 'moved' | 'unchanged' | 'skipped' | 'failed'; detail: string }

async function list(call: Call, companyId: string): Promise<ProfileLike[]> {
  return ((await call('GET', `/companies/${enc(companyId)}/tools/profiles`)) as { profiles: ProfileLike[] }).profiles ?? [];
}

/**
 * Two phases per profile, in this order: add the new connections (the agents keep their old access meanwhile), read the profile back, and only
 * when the new entries are really there drop the legacy ones. A failure in phase 1 leaves the profile exactly as it was.
 */
export async function runMigration(call: Call, companyId: string, connections: AdoConnection[], legacyIds: ReadonlySet<string>): Promise<MigrationResult[]> {
  const results: MigrationResult[] = [];
  for (const item of planMigration(await list(call, companyId), connections, legacyIds)) {
    const r = (outcome: MigrationResult['outcome'], detail: string) => results.push({ profileKey: item.profileKey, name: item.name, outcome, detail });
    if (item.state !== 'ready') { r('skipped', item.reason); continue; }
    try {
      const fresh = (await list(call, companyId)).find((p) => p.id === item.profileId);
      if (!fresh) { r('failed', 'The profile disappeared.'); continue; }
      const entries = fresh.entries ?? [];
      if (item.add.length) await call('PATCH', `/tool-profiles/${enc(item.profileId)}`, { entries: [...entries.map(clean), ...item.add.map((connectionId) => ({ selectorType: 'connection', effect: 'include', connectionId }))] });
      const check = (await list(call, companyId)).find((p) => p.id === item.profileId);
      const present = new Set((check?.entries ?? []).filter((e) => e.selectorType === 'connection').map((e) => e.connectionId));
      const wanted = new Set([...item.add, ...(entries.filter((e) => e.selectorType === 'connection' && e.connectionId).map((e) => e.connectionId as string))]);
      if (item.add.some((id) => !present.has(id))) { r('failed', 'The new connection could not be added; the legacy access was kept.'); continue; }
      const keep = (check?.entries ?? []).filter((e) => !isLegacyEntry(e, legacyIds));
      if (keep.length !== (check?.entries ?? []).length) await call('PATCH', `/tool-profiles/${enc(item.profileId)}`, { entries: keep.map(clean) });
      r(item.add.length || keep.length !== (check?.entries ?? []).length ? 'moved' : 'unchanged', `${wanted.size} connection(s) now included; ${item.legacyEntries} legacy entr${item.legacyEntries === 1 ? 'y' : 'ies'} removed.`);
    } catch (e) { r('failed', `${String((e as Error)?.message ?? e).slice(0, 160)}. The legacy access was kept for this profile.`); }
  }
  return results;
}
