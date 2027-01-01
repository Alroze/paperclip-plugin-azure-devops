import type { Config } from './config.ts';
import type { Service } from './service.ts';

const POLICY_TYPES = {
  build: '0609b952-1397-4640-95ec-e00a01b2c241',
  reviewers: 'fa4e907d-c16b-4a4c-9dfa-4906e5d171dd',
  status: 'cbdc66da-9728-4af8-aada-9a5a32e4a226',
} as const;

/** The Board action is not the exact-target approval tool: it may only requeue one explicitly selected non-Build evaluation. */
export async function requeueBoardPolicyEvaluation(
  svc: Service,
  companyId: string,
  cfg: Config,
  projectName: string,
  projectId: string,
  prId: number,
  evaluationId: string,
): Promise<Array<{ evaluationId: string; before: string | null; after: string | null; outcome?: 'unknown' }>> {
  const evaluations = await svc.read(companyId, cfg, (api) => api.allPolicyEvaluations(projectId, prId)).catch((err) => {
    if ((err as { code?: string }).code === 'ado_bad_request') return [];
    throw err;
  });
  const matches = evaluations.filter((e) => typeof e.evaluationId === 'string' && e.evaluationId.toLowerCase() === evaluationId.toLowerCase());
  if (matches.length !== 1) return [];
  const selected = matches[0]!;
  if (selected.configuration?.isEnabled === false) return [];
  const type = selected.configuration?.type;
  const typeId = typeof type?.id === 'string' ? type.id.toLowerCase() : '';
  const typeName = typeof type?.displayName === 'string' ? type.displayName.trim().toLowerCase() : '';
  const providerName = typeof (type as { name?: unknown } | undefined)?.name === 'string'
    ? (type as { name: string }).name.trim().toLowerCase() : '';
  if (providerName && providerName !== typeName) return [];
  if (typeId === POLICY_TYPES.build || typeName === 'build') {
    throw new Error('Build retries must use the exact-target approval tool');
  }
  const expectedName = typeId === POLICY_TYPES.reviewers ? 'minimum number of reviewers'
    : typeId === POLICY_TYPES.status ? 'status' : '';
  if (!expectedName || typeName !== expectedName) return [];
  const result = await svc.readPrimary(companyId, cfg, (api) => api.requeuePolicyEvaluation(projectName, selected.evaluationId!))
    .catch((err) => ({ status: `error: ${String((err as Error)?.message ?? err).slice(0, 160)}` }));
  if (typeof result?.status !== 'string' || !result.status.trim()) {
    return [{ evaluationId: selected.evaluationId!, before: selected.status ?? null, after: null, outcome: 'unknown' }];
  }
  return [{ evaluationId: selected.evaluationId!, before: selected.status ?? null, after: result.status }];
}
