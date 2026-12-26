// The slice of the Paperclip plugin context the core logic needs, as a port. worker.ts adapts ctx to it; tests supply a fake.
import type { Config, SecretRef } from './config.ts';
import type { FetchPort } from './ado/client.ts';
import type { ResolvedAddress } from './ado/download.ts';

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  execute(sql: string, params?: unknown[]): Promise<{ rowCount: number }>;
}
export class ChildCreateNotSent extends Error {}

export interface IssueRef { id: string; identifier: string; status: string; assigneeAgentId: string | null; title?: string; description?: string; parentId?: string | null }
/** A task this run checked out that the host hides or cannot read: only its id, for internal binding. Never a key or a title. */
export interface HiddenCheckout { id: string; hidden: true }
export interface InteractionState { id: string; status: string; outcome: string | null; resolvedByUserId: string | null; resolvedByAgentId: string | null }
export interface Logger { info(m: string, meta?: Record<string, unknown>): void; warn(m: string, meta?: Record<string, unknown>): void; error(m: string, meta?: Record<string, unknown>): void }

export interface Host {
  db: Db;
  now(): number;
  uuid(): string;
  log: Logger;
  fetch: FetchPort;
  /** Parsed config of one company, or null when the company has none. */
  config(companyId: string): Promise<Config | null>;
  /** Companies that have a saved configuration. */
  configuredCompanies(): Promise<string[]>;
  resolveSecret(companyId: string, ref: SecretRef, configPath: string): Promise<string>;
  /**
   * The credential of a company-owned connection of this plugin, for background work. Absent when the host cannot deliver one (older hosts):
   * the identities in the settings are then used. Never cache the result beyond a minute, never log it.
   */
  connectionCredential?(companyId: string, connectionId: string): Promise<import('./connector/auth.ts').ConnectionInfo | null>;
  issues: {
    findByIdentifier(companyId: string, key: string): Promise<IssueRef | null>;
    get(companyId: string, issueId: string): Promise<IssueRef | null>;
    /** The same read as `get`, but a failed read throws: false means the host answered that this plugin may not see the issue (private, missing or foreign). */
    readable(companyId: string, issueId: string): Promise<boolean>;
    /** Issues that block this issue (blocked-by relations). Throws when they cannot be read: callers must fail closed. Needs the issue.relations.read capability. */
    blockers(companyId: string, issueId: string): Promise<Array<{ id: string; identifier: string; status: string }>>;
    inProgressFor(companyId: string, agentId: string): Promise<IssueRef[]>;
    /** The issue this heartbeat run has checked out (an in-progress issue of the agent), if any. A hidden one is returned as its id only, not as null: the run still has a checkout. */
    checkedOutBy(companyId: string, agentId: string, runId: string): Promise<IssueRef | HiddenCheckout | null>;
    comment(companyId: string, issueId: string, body: string): Promise<void>;
    setStatus(companyId: string, issueId: string, status: string): Promise<void>;
    wake(companyId: string, issueId: string, reason: string, idempotencyKey: string): Promise<void>;
    requestConfirmation(companyId: string, issueId: string, c: { prompt: string; detailsMarkdown: string; acceptLabel: string; rejectLabel: string; idempotencyKey: string; /** Only a person may resolve the card. */ humanOnly?: boolean }): Promise<{ id: string }>;
    interaction(companyId: string, issueId: string, interactionId: string): Promise<InteractionState | null>;
    /** Every card on the issue. For an issue hidden from this plugin the host answers with an empty list, not an error: see readCard. */
    interactions(companyId: string, issueId: string): Promise<InteractionState[]>;
    /** A new issue under `parentId` for one agent. Needs the issues.create capability; callers fall back to a comment when it throws. */
    createChild(companyId: string, parentId: string, c: { title: string; description: string; assigneeAgentId: string; pipelineEventOriginId?: string; reviewRequestOriginId?: string }): Promise<IssueRef>;
    findReviewRequest(companyId: string, parentId: string, originId: string): Promise<IssueRef | null>;
    /** Existence only, read from the database: the child may be hidden from this plugin. Use `get` for anything about it. Throws when the lookup fails. */
    findPipelineEventChild(companyId: string, parentIssueId: string, originId: string): Promise<{ id: string } | null>;
  };
  metric(name: string, value: number, tags?: Record<string, string>): void;
  /** Test hook / loop override. */
  clientDeps?: { apiBase?: (cfg: Config) => string; loginBase?: string; sleep?: (ms: number) => Promise<void>; signedUrlGuard?: (url: URL) => void; resolveHost?: (host: string) => Promise<ResolvedAddress[]>; validateAddresses?: (host: string, addresses: ResolvedAddress[]) => ResolvedAddress[]; downloadDeadlineMs?: number };
}
