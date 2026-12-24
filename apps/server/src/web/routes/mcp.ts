/**
 * Built-in MCP Streamable HTTP endpoint (`POST /mcp`).
 *
 * Implements stateless JSON-RPC 2.0 over HTTP with mandatory `smk_` bearer
 * token authentication, per-tool RBAC/scope enforcement, and `audit_log`
 * recording on every `tools/call`.
 *
 * Supported methods:
 *   - `initialize`
 *   - `notifications/initialized` (and any JSON-RPC notification -> 202)
 *   - `ping`
 *   - `tools/list` (filtered to tools permitted for the token's role/binding)
 *   - `tools/call` (strictly re-verifies role/member + audits every call)
 */
import type { Express, Request, Response } from 'express';

import { atLeast, type Role } from '../../auth/users';
import { getMemberAccountMap } from '../../storage/members';
import { verifyApiToken, type VerifiedApiToken } from '../../storage/api-tokens';
import { recordAudit } from '../../storage/audit';
import type { RequestHostScope } from '../host-scope';
import { presentedApiToken } from '../middleware/api-token';
import { ENDPOINTS } from './registry';
import { buildMcpTools, formatMcpError } from '../mcp/tools';
import { McpToolError, type JsonObject, type McpDeps, type McpToolDefinition } from '../mcp/types';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

export type McpRouteDeps = McpDeps;

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function asObject(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function isRpcRequest(value: unknown): value is JsonRpcRequest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record['jsonrpc'] === '2.0' && typeof record['method'] === 'string' && record['method'].length > 0;
}

function clientIp(req: Request): string {
  const remote = req.socket?.remoteAddress ?? '';
  if (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') {
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',')[0]?.trim();
    if (forwarded) return forwarded;
  }
  return remote;
}

function resolveScope(deps: McpDeps, principal: VerifiedApiToken): RequestHostScope {
  if (principal.scope !== 'self') {
    return { all: true, memberId: principal.member_id, hosts: new Set(), accountsByHost: new Map() };
  }
  const memberId = principal.member_id;
  if (!Number.isInteger(memberId) || (memberId ?? 0) <= 0) {
    return { all: false, memberId: null, hosts: new Set(), accountsByHost: new Map() };
  }
  const byHost = getMemberAccountMap(deps.db, memberId as number);
  return {
    all: false,
    memberId,
    hosts: new Set(byHost.keys()),
    accountsByHost: byHost,
  };
}

function canListTool(tool: McpToolDefinition, principal: VerifiedApiToken): boolean {
  if (!atLeast(principal.role, tool.minRole)) return false;
  if (tool.requiresMember && !(Number.isInteger(principal.member_id) && (principal.member_id ?? 0) > 0)) {
    return false;
  }
  return true;
}

function roleLabel(role: Role): string {
  if (role === 'admin') return 'admin（管理员）';
  if (role === 'operator') return 'operator（运维）';
  return 'viewer（成员）';
}

function negotiateProtocolVersion(requested: unknown): string {
  if (typeof requested === 'string' && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

function serializeTool(tool: McpToolDefinition): JsonObject {
  const out: JsonObject = {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
  if (tool.title) out['title'] = tool.title;
  if (tool.annotations) out['annotations'] = tool.annotations;
  return out;
}

function toolResultPayload(data: unknown): JsonObject {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: 'text', text }],
    isError: false,
  };
}

function toolErrorPayload(code: string, message: string): JsonObject {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: code, message }, null, 2) }],
    isError: true,
  };
}

function rpcOk(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function rpcErr(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function buildInstructions(principal: VerifiedApiToken): string {
  const scopeDesc = principal.scope === 'self'
    ? '仅限本人已绑定主机与个人资源（scope=self）'
    : '全集群主机与资源（scope=all）';
  return [
    `当前已连接到实验室服务器轮询维护平台（Lab Server Monitor）MCP 服务。`,
    `令牌角色：${principal.role}；可见范围：${scopeDesc}。`,
    '常用工作流：先调用 hosts_list / host_detail 查看在线状态与实时 GPU（含 uuid）；',
    '使用 my_containers_list / containers_search 查找并认领容器；',
    '使用 my_links / link_request_submit 申请服务器账号绑定；',
    '使用 reservations_list / reservation_create 管理 GPU 预约。',
  ].join(' ');
}

export function registerMcpRoutes(app: Express, deps: McpRouteDeps): void {
  const tools = buildMcpTools(deps);
  const byName = new Map<string, McpToolDefinition>(tools.map((tool) => [tool.name, tool]));

  const authenticate = (req: Request, res: Response): VerifiedApiToken | null => {
    const raw = presentedApiToken(req);
    if (!raw) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="servermonitor-mcp"');
      res.status(401).json({
        error: 'unauthorized',
        message: '需要有效的 API 令牌（请设置 Authorization: Bearer smk_... 请求头）',
      });
      return null;
    }
    const principal = verifyApiToken(deps.db, raw);
    if (!principal) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="servermonitor-mcp", error="invalid_token"');
      res.status(401).json({
        error: 'invalid_api_token',
        message: 'API 令牌无效或已过期',
      });
      return null;
    }
    return principal;
  };

  const handleSingle = async (
    msg: unknown,
    principal: VerifiedApiToken,
    ip: string,
  ): Promise<JsonRpcResponse | null> => {
    if (!isRpcRequest(msg)) {
      return rpcErr(null, -32600, 'Invalid JSON-RPC 2.0 request');
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const id = hasId ? (msg.id ?? null) : null;
    const method = msg.method;

    // Notifications (no id) require no JSON-RPC response body.
    if (!hasId || method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'initialize') {
      const params = asObject(msg.params);
      return rpcOk(id, {
        protocolVersion: negotiateProtocolVersion(params['protocolVersion']),
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'lab-server-monitor',
          version: deps.appVersion,
        },
        instructions: buildInstructions(principal),
      });
    }

    if (method === 'ping') {
      return rpcOk(id, {});
    }

    if (method === 'tools/list') {
      const visible = tools.filter((tool) => canListTool(tool, principal)).map(serializeTool);
      return rpcOk(id, { tools: visible });
    }

    if (method === 'tools/call') {
      const params = asObject(msg.params);
      const name = typeof params['name'] === 'string' ? params['name'].trim() : '';
      if (!name) {
        return rpcErr(id, -32602, '缺少工具名称 params.name');
      }
      const tool = byName.get(name);
      if (!tool) {
        return rpcErr(id, -32602, `未知工具：${name}`);
      }
      const rawArgs = params['arguments'];
      if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        return rpcErr(id, -32602, 'params.arguments 必须是 JSON 对象');
      }
      const args = asObject(rawArgs);
      const actor = `token:${principal.name}`;
      const target = tool.auditTarget ? tool.auditTarget(args) : name;

      if (!atLeast(principal.role, tool.minRole)) {
        recordAudit(deps.db, {
          actor,
          action: `mcp:${tool.name}`,
          target,
          ip,
          result: `denied:role_required=${tool.minRole}`,
        });
        return rpcOk(
          id,
          toolErrorPayload(
            'forbidden',
            `权限不足：调用 ${tool.name} 需要 ${roleLabel(tool.minRole)} 角色，当前令牌为 ${roleLabel(principal.role)}`,
          ),
        );
      }

      if (tool.requiresMember && !(Number.isInteger(principal.member_id) && (principal.member_id ?? 0) > 0)) {
        recordAudit(deps.db, {
          actor,
          action: `mcp:${tool.name}`,
          target,
          ip,
          result: 'denied:member_required',
        });
        return rpcOk(
          id,
          toolErrorPayload(
            'member_required',
            `工具 ${tool.name} 需要关联实验室成员身份，请使用已绑定成员的 API 令牌`,
          ),
        );
      }

      const scope = resolveScope(deps, principal);
      try {
        const result = await tool.handler({ deps, principal, actor, scope, ip }, args);
        recordAudit(deps.db, {
          actor,
          action: `mcp:${tool.name}`,
          target,
          ip,
          result: 'ok',
        });
        return rpcOk(id, toolResultPayload(result));
      } catch (err) {
        const formatted = err instanceof McpToolError
          ? { code: err.code, message: err.message }
          : formatMcpError(err);
        recordAudit(deps.db, {
          actor,
          action: `mcp:${tool.name}`,
          target,
          ip,
          result: `error:${formatted.code}`,
        });
        return rpcOk(id, toolErrorPayload(formatted.code, formatted.message));
      }
    }

    return rpcErr(id, -32601, `不支持的方法：${method}`);
  };

  // Streamable HTTP: stateless server does not open GET SSE streams.
  app.get(ENDPOINTS.mcp, (req, res) => {
    if (!authenticate(req, res)) return;
    res.setHeader('Allow', 'POST, DELETE');
    res.status(405).json({
      error: 'method_not_allowed',
      message: '请使用 POST /mcp 发送 JSON-RPC 2.0 请求',
    });
  });

  app.delete(ENDPOINTS.mcp, (req, res) => {
    if (!authenticate(req, res)) return;
    res.status(200).json({ ok: true });
  });

  app.post(ENDPOINTS.mcp, async (req, res, next) => {
    try {
      const principal = authenticate(req, res);
      if (!principal) return;
      const ip = clientIp(req);
      const body = req.body;

      res.setHeader('Cache-Control', 'no-store');

      if (Array.isArray(body)) {
        if (body.length === 0) {
          res.status(400).json(rpcErr(null, -32600, 'Empty JSON-RPC batch'));
          return;
        }
        const responses: JsonRpcResponse[] = [];
        for (const item of body) {
          const reply = await handleSingle(item, principal, ip);
          if (reply !== null) responses.push(reply);
        }
        if (responses.length === 0) {
          res.status(202).end();
          return;
        }
        res.status(200).json(responses);
        return;
      }

      const reply = await handleSingle(body, principal, ip);
      if (reply === null) {
        res.status(202).end();
        return;
      }
      res.status(200).json(reply);
    } catch (err) {
      next(err);
    }
  });
}
