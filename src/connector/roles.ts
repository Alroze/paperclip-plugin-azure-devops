// Which bot identity (author or reviewer) a tool may run as. A connection carries one identity and declares it in its settings (`botRole`),
// so each connection lists only the tools that identity may use, and the same rule is applied again at call time.
import { TOOLS, type ToolSpec, type ToolRole } from '../tools/catalog.ts';

export type BotRole = 'author' | 'reviewer';

const AUTHOR_ONLY: ReadonlySet<ToolRole> = new Set(['author', 'author_or_operator', 'proposer', 'bundle_proposer']);
const REVIEWER_ONLY: ReadonlySet<ToolRole> = new Set(['reviewer']);

/** The bot roles a tool may run under. Tools that act as neither (operator, approver, gate, deploy) are available to both. */
export function botRolesFor(spec: Pick<ToolSpec, 'role'>): BotRole[] {
  if (AUTHOR_ONLY.has(spec.role)) return ['author'];
  if (REVIEWER_ONLY.has(spec.role)) return ['reviewer'];
  return ['author', 'reviewer'];
}

export const toolAllowedForBot = (spec: Pick<ToolSpec, 'role'>, bot: BotRole | null): boolean => bot !== null && botRolesFor(spec).includes(bot);

const RISK = { R: 'read', W: 'write', G: 'write' } as const;
/** The dynamic tool list of one connection. Tool names are identical to the legacy tools so tool-access policy and risk carry over. */
export function toolsForBot(bot: BotRole | null): Array<{ name: string; displayName: string; description: string; risk: 'read' | 'write' | 'destructive'; parametersSchema: Record<string, unknown> }> {
  if (!bot) return [];
  return TOOLS.filter((t) => toolAllowedForBot(t, bot)).map((t) => ({ name: t.name, displayName: t.displayName, description: t.description, risk: RISK[t.cls], parametersSchema: t.parametersSchema }));
}
