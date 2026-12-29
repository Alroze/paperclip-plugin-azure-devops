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
  const selected = evaluations.find((e) => e.evaluationId === evaluationId && e.configuration?.isEnabled !== false);
  if (!selected) return [];
  if (selected.configuration?.type?.displayName === 'Build') {
    throw new Error('Build retries must use the exact-target approval tool');
  }
  const result = await svc.read(companyId, cfg, (api) => api.requeuePolicyEvaluation(projectName, selected.evaluationId!))
    .catch((err) => ({ status: `error: ${String((err as Error)?.message ?? err).slice(0, 160)}` }));
  return [{ evaluationId: selected.evaluationId!, before: selected.status ?? null, after: result?.status ?? null }];
}
