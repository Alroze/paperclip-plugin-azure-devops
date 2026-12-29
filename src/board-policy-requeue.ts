import type { Config } from './config.ts';
import type { Service } from './service.ts';

/** The Board action is not the exact-target approval tool: it may only requeue one explicitly selected non-Build evaluation. */
export async function requeueBoardPolicyEvaluation(
  svc: Service,
  companyId: string,
  cfg: Config,
  projectName: string,
  projectId: string,
  prId: number,
  evaluationId: string,
): Promise<Array<{ evaluationId: string; before: string | null; after: string | null }>> {
  const evaluations = await svc.read(companyId, cfg, (api) => api.policyEvaluations(projectName, projectId, prId));
  const matches = evaluations.filter((e) => e.evaluationId === evaluationId);
  if (matches.length !== 1) return [];
  const selected = matches[0]!;
  if (selected.configuration?.isEnabled === false) return [];
  const type = selected.configuration?.type;
  const typeName = typeof type?.displayName === 'string' ? type.displayName.trim() : '';
  const providerName = typeof (type as { name?: unknown } | undefined)?.name === 'string'
    ? (type as { name: string }).name.trim() : '';
  if (!typeName || (providerName && providerName.toLowerCase() !== typeName.toLowerCase())) return [];
  if (typeName.toLowerCase() === 'build') {
    throw new Error('Build retries must use the exact-target approval tool');
  }
  if (!['minimum number of reviewers', 'status'].includes(typeName.toLowerCase())) return [];
  const result = await svc.read(companyId, cfg, (api) => api.requeuePolicyEvaluation(projectName, selected.evaluationId!))
    .catch((err) => ({ status: `error: ${String((err as Error)?.message ?? err).slice(0, 160)}` }));
  return [{ evaluationId: selected.evaluationId!, before: selected.status ?? null, after: result?.status ?? null }];
}
