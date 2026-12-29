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
  const matches = evaluations.filter((e) => e.evaluationId === evaluationId && e.configuration?.isEnabled !== false);
  if (matches.length !== 1) return [];
  const selected = matches[0]!;
  const typeName = selected.configuration?.type?.displayName?.trim();
  if (!typeName) return [];
  if (typeName.toLowerCase() === 'build') {
    throw new Error('Build retries must use the exact-target approval tool');
  }
  // Duplicate evaluation IDs or an unlabelled policy cannot establish which policy
  // the user selected. A named, unique non-Build evaluation retains the Board path.
  const result = await svc.read(companyId, cfg, (api) => api.requeuePolicyEvaluation(projectName, selected.evaluationId!))
    .catch((err) => ({ status: `error: ${String((err as Error)?.message ?? err).slice(0, 160)}` }));
  return [{ evaluationId: selected.evaluationId!, before: selected.status ?? null, after: result?.status ?? null }];
}
