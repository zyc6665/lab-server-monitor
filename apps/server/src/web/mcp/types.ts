/**
 * Shared types for the built-in Streamable HTTP MCP server (`/mcp`).
 *
 * Authentication reuses `smk_` API tokens (`VerifiedApiToken`). Existing REST
 * endpoints remain strictly read-only for API tokens, while MCP tools enforce
 * per-tool role (`viewer < operator < admin`) and scope (`self` vs `all`)
 * checks inside the MCP dispatch layer.
 */
import type { Role } from '../../auth/users';
import type { AppConfig, HostConfig } from '../../config/config';
import type { EventBus } from '../../runtime/event-bus';
import type { VerifiedApiToken } from '../../storage/api-tokens';
import type { RequestHostScope } from '../host-scope';
import type { ContainerSnapshotLike } from '../routes/containers';
import type { TasksSchedulerSource } from '../routes/tasks';

type SqliteDatabase = import('better-sqlite3').Database;

export type JsonObject = Record<string, unknown>;

export interface McpDeps {
  db: SqliteDatabase;
  config: AppConfig;
  appVersion: string;
  eventBus?: EventBus;
  scheduler?: TasksSchedulerSource;
  buildOverview?: () => JsonObject;
  buildHostDetail?: (name: string) => JsonObject | null;
  getContainerSnapshot?: (host: string) => ContainerSnapshotLike | undefined;
  getOnGpuContainers?: (host: string) => ReadonlySet<string>;
  currentServers?: () => HostConfig[];
}

export interface McpToolContext {
  deps: McpDeps;
  principal: VerifiedApiToken;
  /** Token audit actor label (`token:<name>`). */
  actor: string;
  /** Resolved host/account visibility for `principal`. */
  scope: RequestHostScope;
  /** Client IP for audit records. */
  ip: string;
}

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  title?: string;
  description: string;
  minRole: Role;
  /** When true, the token must be linked to a laboratory `member_id`. */
  requiresMember?: boolean;
  annotations?: McpToolAnnotations;
  inputSchema: JsonObject;
  /** Optional helper to format an audit target string from call arguments. */
  auditTarget?: (args: JsonObject) => string;
  handler: (ctx: McpToolContext, args: JsonObject) => Promise<unknown> | unknown;
}

/** Structured domain/permission error surfaced cleanly to MCP clients. */
export class McpToolError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
  ) {
    super(message);
    this.name = 'McpToolError';
  }
}
