/**
 * Built-in MCP tool catalog for Lab Server Monitor.
 *
 * Five tool domains:
 *   1. Hosts & GPU status (`hosts_list`, `host_detail`, `host_history`, `disk_health`)
 *   2. Containers (`my_containers_list`, `containers_search`, `container_claim_submit`, `container_claim_withdraw`)
 *   3. Account links (`my_links`, `link_request_submit`, `my_link_requests`)
 *   4. Reservations / Alerts / Tasks (`reservations_list`, `reservation_create`, `reservation_cancel`,
 *      `alerts_list`, `alert_ack`, `alert_note`, `alert_resolve`, `tasks_list`, `task_run`)
 *   5. Admin user & account management (`admin_web_users_list`, `admin_web_user_update`,
 *      `admin_members_list`, `admin_member_create`, `admin_member_update`,
 *      `admin_member_links_list`, `admin_member_link_bind`,
 *      `admin_link_requests_list`, `admin_link_request_decide`,
 *      `admin_container_claims_list`, `admin_container_claim_decide`,
 *      `admin_lifecycle_summary`)
 *
 * Security invariants:
 *   - Never expose raw SSH credentials, password hashes, host IP addresses,
 *     full 64-char Docker container IDs, or host instance hashes.
 *   - Every read/write enforces `ctx.scope` (`self` vs `all`) and `tool.minRole`.
 */
import { atLeast, listWebUsers, updateWebUser, WebUsersError } from '../../auth/users';
import { loadEffectiveSettings } from '../../config/service';
import { TaskNotFoundError, TaskRunningError } from '../../runtime/scheduler';
import { buildTaskCatalog } from '../../runtime/task-catalog';
import {
  approveLinkRequest,
  createLinkRequest,
  LinkRequestError,
  listLinkRequests,
  listMemberLinks,
  rejectLinkRequest,
} from '../../storage/account-link-requests';
import {
  acknowledgeAlert,
  countAlertsByStatus,
  getAlert,
  listAlerts,
  listSilences,
  resolveAlert,
  setAlertNote,
  type AlertRow,
} from '../../storage/alerts';
import {
  approveClaim,
  assertMemberLinkOnHost,
  ContainerError,
  containerRef,
  createContainerClaim,
  createReleaseClaim,
  getClaim,
  listActiveBindings,
  listClaims,
  listMemberContainers,
  normalizeContainerId,
  rejectClaim,
  withdrawClaim,
  type ContainerBindingRow,
  type ContainerClaimRow,
  type ContainerClaimStatus,
} from '../../storage/container-bindings';
import { changeReservation, ReservationError, reservations } from '../../storage/gpu-reservations';
import {
  accountLifecycleSummary,
  listLifecycleAccounts,
  type LifecycleStatus,
} from '../../storage/lifecycle';
import {
  addUsernameAliases,
  countServerAccountLinks,
  createMember,
  linkAccountToMember,
  listMembers,
  listMemberUsernames,
  listServerAccountLinks,
  MembersError,
  reconcileMemberLinks,
  syncUsernameAliases,
  updateMember,
} from '../../storage/members';
import { fetchHostHistory } from '../../storage/metrics-read';
import {
  filterMetricsForAccounts,
  filterVisibleHosts,
  isAlertVisible,
  isHostVisible,
  memberAlertFingerprints,
} from '../host-scope';
import { toLocalIso } from '../local-iso';
import type { ContainerCatalogEntry, ContainerSnapshotLike } from '../routes/containers';
import { buildDiskHealthContext } from '../routes/disk-health';
import { createOverviewBuilders } from '../routes/overview';
import { configuredHostNames } from '../routes/pages';
import { buildTaskSummaries, type TasksScheduler } from '../routes/tasks';
import { McpToolError, type JsonObject, type McpDeps, type McpToolContext, type McpToolDefinition } from './types';

const MAX_CATALOG_AGE_MS = 90_000;
const MAX_FUTURE_SKEW_MS = 5_000;
const MEMBER_LOOKUP_LIMIT = 30;
const MEMBER_LOOKUP_WINDOW_MS = 60_000;

const ALERT_RANGE_HOURS: Readonly<Record<string, number>> = {
  '24h': 24,
  '7d': 24 * 7,
  '30d': 24 * 30,
};

function asObj(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function reqString(args: JsonObject, key: string, label = key): string {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new McpToolError('invalid_argument', `参数 ${label} 必须为非空字符串`);
  }
  return value.trim();
}

function optString(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new McpToolError('invalid_argument', `参数 ${key} 必须为字符串`);
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function reqPositiveInt(args: JsonObject, key: string, label = key): number {
  const value = Number(args[key]);
  if (!Number.isInteger(value) || value <= 0) {
    throw new McpToolError('invalid_argument', `参数 ${label} 必须为正整数`);
  }
  return value;
}

function optInt(args: JsonObject, key: string, fallback: number, min: number, max: number): number {
  const raw = args[key];
  if (raw === undefined || raw === null) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new McpToolError('invalid_argument', `参数 ${key} 必须为整数`);
  }
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function optBool(args: JsonObject, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new McpToolError('invalid_argument', `参数 ${key} 必须为布尔值`);
  }
  return value;
}

function readTimezone(deps: McpDeps): string {
  const settings = loadEffectiveSettings(deps.db);
  const monitoring = asObj(settings.monitoring);
  const tz = monitoring['timezone'];
  return typeof tz === 'string' && tz ? tz : 'Asia/Shanghai';
}

function isFreshCatalog(snapshot: ContainerSnapshotLike | undefined, now = Date.now()): boolean {
  if (!snapshot || snapshot.quality !== 'ok') return false;
  if (!snapshot.instance || snapshot.instance.trim() === '') return false;
  if (!Number.isFinite(snapshot.sampled_at) || snapshot.sampled_at <= 0) return false;
  if (snapshot.sampled_at > now + MAX_FUTURE_SKEW_MS) return false;
  return now - snapshot.sampled_at <= MAX_CATALOG_AGE_MS;
}

function findMemberContainer(
  snapshot: ContainerSnapshotLike,
  input: string,
): ContainerCatalogEntry | null {
  const raw = input.trim();
  if (raw === '') return null;
  const lowered = raw.toLowerCase();
  if (/^[0-9a-f]{12,64}$/.test(lowered)) {
    const matches = snapshot.containers.filter((entry) =>
      String(entry.id).toLowerCase().startsWith(lowered),
    );
    if (matches.length === 1) return matches[0];
  }
  const byName = snapshot.containers.filter((entry) => entry.name === raw);
  return byName.length === 1 ? byName[0] : null;
}

function bindingSummary(binding: ContainerBindingRow): JsonObject {
  return {
    id: binding.id,
    kind: binding.kind,
    display_name: binding.display_name,
    account: binding.account,
    link_id: binding.link_id,
  };
}

function claimProjection(claim: ContainerClaimRow): JsonObject {
  return {
    id: claim.id,
    host: claim.host_name,
    name: claim.container_name ?? '',
    account: claim.account,
    display_name: claim.display_name ?? '',
    kind: claim.kind,
    status: claim.status,
    reason: claim.reason,
    created_at: claim.created_at,
    member_id: claim.member_id,
    container_ref: containerRef(claim.container_id),
    binding_id: claim.binding_id ?? null,
    link_id: claim.link_id,
  };
}

function resolveScheduler(deps: McpDeps): TasksScheduler | null {
  const source = deps.scheduler ?? null;
  if (typeof source === 'function') return source();
  return source;
}

/** Maps domain/storage exceptions into clean `{ code, message }` error payloads. */
export function formatMcpError(err: unknown): { code: string; message: string } {
  if (err instanceof McpToolError) return { code: err.code, message: err.message };
  if (err instanceof ContainerError) return { code: err.code, message: err.message };
  if (err instanceof ReservationError) return { code: 'reservation_failed', message: err.message };
  if (err instanceof LinkRequestError) return { code: err.code, message: err.message };
  if (err instanceof MembersError) return { code: err.code, message: err.message };
  if (err instanceof WebUsersError) return { code: err.code, message: err.message };
  if (err instanceof TaskNotFoundError || (err instanceof Error && err.name === 'TaskNotFoundError')) {
    return { code: 'unknown_task', message: err instanceof Error ? err.message : '未知任务' };
  }
  if (err instanceof TaskRunningError || (err instanceof Error && err.name === 'TaskRunningError')) {
    return { code: 'task_running', message: '任务正在运行，请稍后再试' };
  }
  return { code: 'internal_error', message: err instanceof Error ? err.message : '工具执行失败' };
}

function sanitizeAlert(row: AlertRow, timeZone: string): JsonObject {
  return {
    id: row.id,
    host_name: row.host_name,
    category: row.category,
    severity: row.severity,
    status: row.status,
    title: row.title,
    message: row.message,
    created_at: toLocalIso(row.created_at, timeZone),
    ack_at: row.ack_at ? toLocalIso(row.ack_at, timeZone) : null,
    acknowledged_by: row.acknowledged_by ?? null,
    resolved_at: row.resolved_at ? toLocalIso(row.resolved_at, timeZone) : null,
    assignee: row.assignee ?? null,
    note: row.note ?? null,
  };
}

function parseStartsAt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.trunc(raw);
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  throw new McpToolError('invalid_argument', 'starts_at 必须为毫秒时间戳或有效的 ISO-8601 时间字符串');
}

function requireMemberId(ctx: McpToolContext): number {
  const id = ctx.principal.member_id;
  if (!Number.isInteger(id) || (id ?? 0) <= 0) {
    throw new McpToolError('member_required', '当前令牌未绑定实验室成员身份', 403);
  }
  return id as number;
}

/** Builds the complete MCP tool catalog bound to `deps`. */
export function buildMcpTools(deps: McpDeps): McpToolDefinition[] {
  const builders = createOverviewBuilders(deps.db, deps.config);
  const buildOverview = deps.buildOverview ?? builders.buildOverview;
  const buildHostDetail = deps.buildHostDetail ?? builders.buildHostDetail;
  const claimLookups = new Map<number, number[]>();

  const snapshotFor = (host: string): ContainerSnapshotLike | undefined => {
    if (!deps.getContainerSnapshot) return undefined;
    try {
      return deps.getContainerSnapshot(host);
    } catch {
      return undefined;
    }
  };

  const onGpuFor = (host: string): ReadonlySet<string> => {
    try {
      return deps.getOnGpuContainers?.(host) ?? new Set<string>();
    } catch {
      return new Set<string>();
    }
  };

  const allowMemberLookup = (memberId: number): boolean => {
    const now = Date.now();
    const recent = (claimLookups.get(memberId) ?? []).filter((t) => now - t < MEMBER_LOOKUP_WINDOW_MS);
    if (recent.length >= MEMBER_LOOKUP_LIMIT) {
      claimLookups.set(memberId, recent);
      return false;
    }
    recent.push(now);
    claimLookups.set(memberId, recent);
    return true;
  };

  const configuredNames = (): string[] => {
    const servers = deps.currentServers ? deps.currentServers() : deps.config.servers;
    return configuredHostNames({ servers });
  };

  const liveByHost = (now = Date.now()) => {
    const map = new Map<string, ReturnType<NonNullable<McpDeps['eventBus']>['live']['latest']>[number]>();
    for (const sample of deps.eventBus?.live.latest(now) ?? []) {
      map.set(sample.host, sample);
    }
    return map;
  };

  return [
    // =========================================================================
    // Domain 1: Hosts & GPU status
    // =========================================================================
    {
      name: 'hosts_list',
      title: '主机与 GPU 状态列表',
      description: '列出当前可见的实验室服务器概览，包括在线状态、CPU/内存/磁盘/GPU 显存占用、活跃告警数与实时 GPU 摘要。受令牌可见范围（scope）约束。',
      minRole: 'viewer',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['all', 'online', 'offline'],
            description: '按在线状态过滤，默认 all',
          },
          group: { type: 'string', description: '按主机分组名过滤（可选）' },
          query: { type: 'string', description: '按主机名或标签关键词过滤（可选）' },
        },
        additionalProperties: false,
      },
      handler: (ctx, args) => {
        const statusFilter = optString(args, 'status') ?? 'all';
        const groupFilter = optString(args, 'group')?.toLowerCase();
        const queryFilter = optString(args, 'query')?.toLowerCase();
        const overview = buildOverview();
        const rawHosts = asArray(overview['hosts']).map(asObj);
        const liveMap = liveByHost();

        const visible = rawHosts.filter((row) => isHostVisible(ctx.scope, String(row['name'] ?? '')));
        const filtered = visible.filter((row) => {
          const online = row['online'] === true;
          if (statusFilter === 'online' && !online) return false;
          if (statusFilter === 'offline' && online) return false;
          if (groupFilter && String(row['group'] ?? '').toLowerCase() !== groupFilter) return false;
          if (queryFilter) {
            const name = String(row['name'] ?? '').toLowerCase();
            const group = String(row['group'] ?? '').toLowerCase();
            const tags = asArray(row['tags']).map((t) => String(t).toLowerCase()).join(' ');
            if (!name.includes(queryFilter) && !group.includes(queryFilter) && !tags.includes(queryFilter)) {
              return false;
            }
          }
          return true;
        });

        const hosts = filtered.map((row) => {
          const name = String(row['name'] ?? '');
          const live = liveMap.get(name);
          const gpus = live && live.quality === 'ok'
            ? live.gpus.map((g) => ({
                index: g.index,
                uuid: g.uuid,
                name: g.name,
                util_pct: g.util,
                mem_used_mb: g.used_mb,
                mem_total_mb: g.total_mb,
                temp_c: g.temperature,
                busy: g.busy ?? null,
              }))
            : asArray(row['gpus']).map((item) => {
                const g = asObj(item);
                return {
                  index: g['index'] ?? null,
                  name: g['name'] ?? null,
                  util_pct: g['utilization_percent'] ?? g['util_pct'] ?? null,
                  mem_used_mb: g['memory_used_mb'] ?? g['mem_used_mb'] ?? null,
                  mem_total_mb: g['memory_total_mb'] ?? g['mem_total_mb'] ?? null,
                  temp_c: g['temperature_c'] ?? g['temp_c'] ?? null,
                };
              });
          return {
            name,
            group: row['group'] ?? '未分组',
            tags: asArray(row['tags']),
            online: row['online'] === true,
            collected_at: row['collected_at'] ?? null,
            cpu_percent: row['cpu_percent'] ?? null,
            memory_percent: row['memory_percent'] ?? null,
            disk_percent: row['disk_percent'] ?? null,
            gpu_memory_percent: row['gpu_memory_percent'] ?? null,
            gpu_memory: row['gpu_memory'] ?? null,
            gpu_count: gpus.length,
            gpus,
            container_count: row['container_count'] ?? 0,
            active_alert_count: row['active_alert_count'] ?? 0,
            silenced: row['silenced'] === true,
            disk_health: row['disk_health'] ?? null,
            uptime: row['uptime'] ?? '',
          };
        });

        return {
          total: hosts.length,
          online: hosts.filter((h) => h.online).length,
          offline: hosts.filter((h) => !h.online).length,
          hosts,
        };
      },
    },

    {
      name: 'gpu_find_free',
      title: '智能查找空闲 GPU',
      description: '按最小空闲显存（GiB）、GPU 型号、同机张数与未来无预约/维护冲突窗口，直接筛选当前可见主机上的推荐空闲 GPU（返回可直接用于 reservation_create 的 uuid）。',
      minRole: 'viewer',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          min_free_gb: { type: 'number', description: '单卡最少空闲显存（GiB），默认 0' },
          model: { type: 'string', description: 'GPU 型号关键词过滤，例如 4090、A100（可选）' },
          count: { type: 'integer', description: '同一主机最少满足张数，默认 1' },
          window_minutes: { type: 'integer', description: '未来无预约/维护冲突的检查时长（分钟，0–480，默认 60）' },
          max_util_pct: { type: 'number', description: '允许的最大当前 GPU 利用率百分比（0–100，默认 20）' },
          host: { type: 'string', description: '限定主机名（可选）' },
        },
        additionalProperties: false,
      },
      auditTarget: (args) => String(args['model'] ?? args['host'] ?? 'all'),
      handler: (ctx, args) => {
        const minFreeGbRaw = args['min_free_gb'];
        const minFreeGb = minFreeGbRaw === undefined || minFreeGbRaw === null ? 0 : Number(minFreeGbRaw);
        if (!Number.isFinite(minFreeGb) || minFreeGb < 0) {
          throw new McpToolError('invalid_argument', '参数 min_free_gb 必须为非负数字');
        }
        const maxUtilRaw = args['max_util_pct'];
        const maxUtilPct = maxUtilRaw === undefined || maxUtilRaw === null ? 20 : Number(maxUtilRaw);
        if (!Number.isFinite(maxUtilPct) || maxUtilPct < 0 || maxUtilPct > 100) {
          throw new McpToolError('invalid_argument', '参数 max_util_pct 必须在 0–100 之间');
        }
        const minCount = optInt(args, 'count', 1, 1, 16);
        const windowMinutes = optInt(args, 'window_minutes', 60, 0, 480);
        const modelNeedle = optString(args, 'model')?.toLowerCase();
        const hostFilter = optString(args, 'host');
        if (hostFilter && !isHostVisible(ctx.scope, hostFilter)) {
          throw new McpToolError('forbidden', `无权查看主机 ${hostFilter}`, 403);
        }

        const now = Date.now();
        const windowEnd = now + windowMinutes * 60_000;
        const minFreeMb = minFreeGb * 1024;
        const servers = deps.currentServers ? deps.currentServers() : deps.config.servers;
        const groupByHost = new Map(servers.map((s) => [s.name, s.group || '未分组'] as const));

        // Check active/upcoming maintenance silences and reservations
        const silences = listSilences(deps.db, { activeOnly: false });
        const hostInMaintenance = (host: string): boolean => {
          if (windowMinutes <= 0) return false;
          const group = groupByHost.get(host) ?? '未分组';
          return silences.some((w) => {
            const starts = Date.parse(w.starts_at);
            const ends = Date.parse(w.ends_at);
            if (!Number.isFinite(starts) || !Number.isFinite(ends)) return false;
            if (!(starts < windowEnd && ends > now)) return false;
            return w.scope_type === 'all'
              || (w.scope_type === 'host' && w.scope === host)
              || (w.scope_type === 'group' && w.scope === group);
          });
        };

        const resView = reservations(
          deps.db,
          deps.config,
          ctx.scope.all ? null : ctx.principal.member_id,
          now,
          deps.eventBus?.live,
        );
        const calendar = Array.isArray(resView.calendar) ? resView.calendar : [];
        const cardReservedSoon = (host: string, uuid: string): boolean => {
          if (windowMinutes <= 0) return false;
          return calendar.some((slot) =>
            slot.host === host
            && (slot.uuid === null || slot.uuid === uuid)
            && slot.starts_at < windowEnd
            && slot.ends_at > now,
          );
        };

        const liveMap = liveByHost(now);
        const matchedHosts: JsonObject[] = [];
        const candidates: JsonObject[] = [];

        for (const [host, sample] of liveMap.entries()) {
          if (!isHostVisible(ctx.scope, host)) continue;
          if (hostFilter && host !== hostFilter) continue;
          if (sample.quality !== 'ok') continue;
          if (now - sample.received_at > Math.max(15_000, (sample.interval_ms || 5000) * 3)) continue;
          if (hostInMaintenance(host)) continue;

          const freeGpus: JsonObject[] = [];
          for (const gpu of sample.gpus) {
            if (!gpu.uuid) continue;
            if (modelNeedle && !gpu.name.toLowerCase().includes(modelNeedle)) continue;
            if (gpu.total_mb == null || gpu.used_mb == null) continue;
            const freeMb = Math.max(0, gpu.total_mb - gpu.used_mb);
            if (freeMb < minFreeMb) continue;
            if (gpu.util != null && gpu.util > maxUtilPct) continue;
            if (gpu.busy === true && gpu.used_mb > gpu.total_mb * 0.15) continue;
            if (cardReservedSoon(host, gpu.uuid)) continue;
            freeGpus.push({
              host,
              index: gpu.index,
              uuid: gpu.uuid,
              name: gpu.name,
              free_mb: freeMb,
              free_gb: Number((freeMb / 1024).toFixed(1)),
              used_mb: gpu.used_mb,
              total_mb: gpu.total_mb,
              util_pct: gpu.util,
              temp_c: gpu.temperature,
            });
          }

          if (freeGpus.length >= minCount) {
            freeGpus.sort((a, b) => Number(b['free_mb']) - Number(a['free_mb']));
            matchedHosts.push({
              host,
              group: groupByHost.get(host) ?? '未分组',
              free_gpu_count: freeGpus.length,
              total_gpu_count: sample.gpus.length,
              sampled_at: sample.sampled_at,
              gpus: freeGpus,
            });
            candidates.push(...freeGpus);
          }
        }

        matchedHosts.sort((a, b) => Number(b['free_gpu_count']) - Number(a['free_gpu_count']));
        return {
          query: {
            min_free_gb: minFreeGb,
            model: modelNeedle ?? null,
            count: minCount,
            window_minutes: windowMinutes,
            max_util_pct: maxUtilPct,
          },
          matched_host_count: matchedHosts.length,
          total_candidates: candidates.length,
          matched_hosts: matchedHosts,
          candidates,
        };
      },
    },

    {
      name: 'host_detail',
      title: '单主机实时详情',
      description: '查看指定主机的详细信息，包括 CPU/内存/负载、每张 GPU 实时状态（含用于预约的 uuid）、服务检查、磁盘健康与可见告警。',
      minRole: 'viewer',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string', description: '主机名称（如 4090、A100、k80）' },
        },
        required: ['host'],
        additionalProperties: false,
      },
      auditTarget: (args) => String(args['host'] ?? 'host_detail'),
      handler: (ctx, args) => {
        const host = reqString(args, 'host');
        if (!isHostVisible(ctx.scope, host)) {
          throw new McpToolError('forbidden', `无权查看主机 ${host}（超出令牌可见范围）`, 403);
        }
        const raw = buildHostDetail(host);
        if (!raw) {
          throw new McpToolError('not_found', `未找到主机：${host}`, 404);
        }

        const detail = { ...raw };
        // Never leak internal host IP addresses over MCP.
        delete detail['host'];
        delete detail['address'];

        const rawMetrics = detail['metrics'];
        if (!ctx.scope.all) {
          const allowed = ctx.scope.accountsByHost.get(host) ?? new Set<string>();
          detail['metrics'] = filterMetricsForAccounts(rawMetrics, allowed);
          if (Array.isArray(detail['alerts'])) {
            detail['alerts'] = detail['alerts'].filter((item) =>
              isAlertVisible(ctx.scope, asObj(item)),
            );
          }
          if (Array.isArray(detail['users'])) {
            detail['users'] = detail['users'].filter((item) => {
              const username = asObj(item)['username'];
              return typeof username === 'string' && allowed.has(username);
            });
          }
        }

        const live = liveByHost().get(host);
        return {
          name: detail['name'] ?? host,
          group: detail['group'] ?? '未分组',
          online: detail['online'] === true,
          collected_at: detail['collected_at'] ?? null,
          metrics: detail['metrics'] ?? null,
          live_gpus: live && live.quality === 'ok'
            ? {
                sampled_at: live.sampled_at,
                gpus: live.gpus,
              }
            : null,
          disk_health: detail['disk_health'] ?? null,
          checks: detail['checks'] ?? [],
          alerts: detail['alerts'] ?? [],
        };
      },
    },

    {
      name: 'host_history',
      title: '主机历史监控指标',
      description: '查询指定主机在 24h / 7d / 30d / 90d 内的 CPU、内存、磁盘与 GPU 历史趋势序列。',
      minRole: 'viewer',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string', description: '主机名称' },
          range: {
            type: 'string',
            enum: ['24h', '7d', '30d', '90d'],
            description: '时间范围，默认 24h',
          },
        },
        required: ['host'],
        additionalProperties: false,
      },
      auditTarget: (args) => `${String(args['host'] ?? '')}:${String(args['range'] ?? '24h')}`,
      handler: (ctx, args) => {
        const host = reqString(args, 'host');
        if (!isHostVisible(ctx.scope, host)) {
          throw new McpToolError('forbidden', `无权查看主机 ${host} 的历史指标`, 403);
        }
        const range = optString(args, 'range') ?? '24h';
        if (range !== '24h' && range !== '7d' && range !== '30d' && range !== '90d') {
          throw new McpToolError('invalid_argument', 'range 仅支持 24h、7d、30d 或 90d');
        }
        const tz = readTimezone(deps);
        const points = fetchHostHistory(deps.db, host, { rangeKey: range, tz });
        return { host, range, timezone: tz, count: points.length, points };
      },
    },

    {
      name: 'disk_health',
      title: '磁盘健康汇总',
      description: '查询可见主机的物理磁盘健康状态、告警/严重磁盘数与温度统计。可指定单台主机过滤。',
      minRole: 'viewer',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string', description: '按主机名过滤（可选）' },
        },
        additionalProperties: false,
      },
      auditTarget: (args) => String(args['host'] ?? 'all'),
      handler: (ctx, args) => {
        const hostFilter = optString(args, 'host');
        if (hostFilter && !isHostVisible(ctx.scope, hostFilter)) {
          throw new McpToolError('forbidden', `无权查看主机 ${hostFilter} 的磁盘健康`, 403);
        }
        const context = buildDiskHealthContext(deps.db, deps.config);
        const visibleHosts = context.hosts
          .filter((row) => isHostVisible(ctx.scope, String(row['name'] ?? '')))
          .filter((row) => !hostFilter || String(row['name'] ?? '') === hostFilter)
          .map((row) => {
            const copy = { ...row };
            delete copy['host']; // Omit raw IP address.
            delete copy['search_text'];
            return copy;
          });

        let healthy = 0;
        let warning = 0;
        let critical = 0;
        for (const row of visibleHosts) {
          healthy += Number(row['healthy'] ?? 0);
          warning += Number(row['warning'] ?? 0);
          critical += Number(row['critical'] ?? 0);
        }
        return {
          totals: { healthy, warning, critical, drives: healthy + warning + critical },
          hosts: visibleHosts,
        };
      },
    },

    // =========================================================================
    // Domain 2: Containers
    // =========================================================================
    {
      name: 'my_containers_list',
      title: '我的容器与可认领列表',
      description: '查看当前成员已认领的 Docker 容器、已绑定的主机账号（含 link_id）、认领申请记录，以及所在主机上尚未被认领的运行中容器。',
      minRole: 'viewer',
      requiresMember: true,
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: (ctx) => {
        const memberId = requireMemberId(ctx);
        const view = listMemberContainers(deps.db, memberId);
        const snapshots = new Map<string, ContainerSnapshotLike | undefined>();
        const snapshotOf = (host: string): ContainerSnapshotLike | undefined => {
          if (!snapshots.has(host)) snapshots.set(host, snapshotFor(host));
          return snapshots.get(host);
        };

        const containers = view.containers.map((item) => {
          const snapshot = snapshotOf(item.host);
          const live = snapshot?.containers.find(
            (entry) => normalizeContainerId(entry.id) === item.container_id,
          );
          return {
            binding_id: item.id,
            host: item.host,
            container_ref: item.container_ref,
            name: live?.name ?? item.name,
            running: live !== undefined,
            kind: item.kind,
            account: item.account,
            display_name: item.display_name,
            started_at: item.started_at,
          };
        });

        const accountHosts = [...new Set(view.accounts.map((a) => a.host))].sort((a, b) => a.localeCompare(b));
        const available: JsonObject[] = [];
        const catalogs: JsonObject[] = [];
        for (const host of accountHosts) {
          const snapshot = snapshotOf(host);
          const fresh = isFreshCatalog(snapshot);
          catalogs.push({
            host,
            quality: snapshot?.quality ?? 'unsupported',
            sampled_at: snapshot?.sampled_at ?? 0,
            fresh,
          });
          if (!fresh || !snapshot) continue;
          const bound = new Set(
            listActiveBindings(deps.db, host, snapshot.instance).map((b) => b.container_id),
          );
          const ownPending = new Set(
            view.claims
              .filter((c) =>
                c.kind === 'claim'
                && c.status === 'pending'
                && c.host_name === host
                && c.host_instance === snapshot.instance)
              .map((c) => c.container_id),
          );
          const onGpu = onGpuFor(host);
          for (const entry of snapshot.containers) {
            const id = normalizeContainerId(entry.id);
            if (id === null || bound.has(id) || ownPending.has(id)) continue;
            available.push({
              host,
              container_ref: containerRef(id),
              name: entry.name,
              on_gpu: onGpu.has(id),
            });
          }
        }

        return {
          containers,
          accounts: view.accounts,
          claims: view.claims.map(claimProjection),
          available,
          catalogs,
        };
      },
    },

    {
      name: 'containers_search',
      title: '搜索运行中容器',
      description: '按主机、关键词或是否占用 GPU 搜索可见容器。成员令牌（scope=self）仅返回本人已绑定主机上的可认领容器；运维/管理员可查看全集群运行中容器及归属。',
      minRole: 'viewer',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string', description: '主机名过滤（可选）' },
          query: { type: 'string', description: '容器名或 12 位 container_ref 关键词（可选）' },
          on_gpu: { type: 'boolean', description: '仅看正在占用 GPU 的容器（可选）' },
        },
        additionalProperties: false,
      },
      auditTarget: (args) => String(args['host'] ?? args['query'] ?? 'all'),
      handler: (ctx, args) => {
        const hostFilter = optString(args, 'host');
        const query = optString(args, 'query')?.toLowerCase();
        const onGpuFilter = optBool(args, 'on_gpu');
        if (hostFilter && !isHostVisible(ctx.scope, hostFilter)) {
          throw new McpToolError('forbidden', `无权搜索主机 ${hostFilter} 的容器`, 403);
        }

        const hosts = (ctx.scope.all ? configuredNames() : [...ctx.scope.hosts].sort((a, b) => a.localeCompare(b)))
          .filter((name) => !hostFilter || name === hostFilter);

        const items: JsonObject[] = [];
        for (const host of hosts) {
          const snapshot = snapshotFor(host);
          if (!isFreshCatalog(snapshot) || !snapshot) continue;
          const bindings = listActiveBindings(deps.db, host, snapshot.instance);
          const byId = new Map(bindings.map((b) => [b.container_id, b] as const));
          const onGpu = onGpuFor(host);

          for (const entry of snapshot.containers) {
            const id = normalizeContainerId(entry.id);
            if (id === null) continue;
            const binding = byId.get(id);
            // Self-scoped members only see unclaimed containers (matching `/api/my/containers`).
            if (!ctx.scope.all && binding) continue;
            const ref = containerRef(id);
            const gpuActive = onGpu.has(id);
            if (onGpuFilter !== undefined && gpuActive !== onGpuFilter) continue;
            if (query && !entry.name.toLowerCase().includes(query) && !ref.includes(query)) continue;
            items.push({
              host,
              container_ref: ref,
              name: entry.name,
              on_gpu: gpuActive,
              ...(ctx.scope.all ? { binding: binding ? bindingSummary(binding) : null } : {}),
            });
          }
        }
        return { total: items.length, containers: items };
      },
    },

    {
      name: 'container_claim_submit',
      title: '提交容器认领或释放申请',
      description: '提交 Docker 容器认领申请（kind=claim，需 host、link_id、name 或 12 位以上 container_ref）或释放申请（kind=release，需 binding_id）。',
      minRole: 'viewer',
      requiresMember: true,
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          kind: {
            type: 'string',
            enum: ['claim', 'release'],
            description: '申请类型：claim（认领，默认）或 release（释放）',
          },
          host: { type: 'string', description: '认领时必填：主机名' },
          link_id: { type: 'integer', description: '认领时必填：本人该主机的账号绑定 ID（可从 my_containers_list.accounts 获取）' },
          name: { type: 'string', description: '认领时必填：精确容器名或至少 12 位十六进制容器 ID 前缀' },
          binding_id: { type: 'integer', description: '释放时必填：已有绑定 ID' },
          reason: { type: 'string', description: '申请说明（可选）' },
        },
        additionalProperties: false,
      },
      auditTarget: (args) => args['kind'] === 'release'
        ? `release:${String(args['binding_id'] ?? '')}`
        : `${String(args['host'] ?? '')}/${String(args['name'] ?? '')}`,
      handler: (ctx, args) => {
        const memberId = requireMemberId(ctx);
        const kind = optString(args, 'kind') ?? 'claim';
        if (kind === 'release') {
          const bindingId = reqPositiveInt(args, 'binding_id');
          const claim = createReleaseClaim(deps.db, {
            memberId,
            bindingId,
            reason: optString(args, 'reason'),
            createdBy: ctx.actor,
          });
          return { ok: true, claim: claimProjection(claim) };
        }
        if (kind !== 'claim') {
          throw new McpToolError('invalid_argument', 'kind 只能为 claim 或 release');
        }
        const host = reqString(args, 'host');
        const linkId = reqPositiveInt(args, 'link_id');
        const containerInput = reqString(args, 'name', 'name（容器名或 12 位 ID）');
        assertMemberLinkOnHost(deps.db, memberId, linkId, host);
        if (!allowMemberLookup(memberId)) {
          throw new McpToolError('rate_limited', '容器查找请求过于频繁，请稍后再试', 429);
        }
        const snapshot = snapshotFor(host);
        if (!isFreshCatalog(snapshot) || !snapshot) {
          throw new McpToolError('catalog_unavailable', '当前容器清单不可用或已过期，请稍后再试', 409);
        }
        const found = findMemberContainer(snapshot, containerInput);
        if (!found) {
          throw new McpToolError('container_not_found', '未找到该容器，请填写准确的容器名或至少 12 位 ID 前缀', 409);
        }
        const claim = createContainerClaim(deps.db, {
          memberId,
          hostName: host,
          hostInstance: snapshot.instance,
          containerId: found.id,
          containerName: found.name,
          linkId,
          reason: optString(args, 'reason'),
          createdBy: ctx.actor,
        });
        return { ok: true, claim: claimProjection(claim) };
      },
    },

    {
      name: 'container_claim_withdraw',
      title: '撤回容器认领申请',
      description: '撤回当前成员自己提交的待审批容器认领/释放申请。',
      minRole: 'viewer',
      requiresMember: true,
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          claim_id: { type: 'integer', description: '申请 ID' },
          reason: { type: 'string', description: '撤回说明（可选）' },
        },
        required: ['claim_id'],
        additionalProperties: false,
      },
      auditTarget: (args) => `claim:${String(args['claim_id'] ?? '')}`,
      handler: (ctx, args) => {
        const memberId = requireMemberId(ctx);
        const claimId = reqPositiveInt(args, 'claim_id');
        const claim = withdrawClaim(deps.db, claimId, memberId, optString(args, 'reason'));
        return { ok: true, claim: claimProjection(claim) };
      },
    },

    // =========================================================================
    // Domain 3: Account Links (Self-service)
    // =========================================================================
    {
      name: 'my_links',
      title: '我的服务器账号绑定与可选主机',
      description: '查看当前成员已绑定的 Linux 服务器账号列表，以及平台上可申请绑定的全部主机名称。',
      minRole: 'viewer',
      requiresMember: true,
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: (ctx) => {
        const memberId = requireMemberId(ctx);
        const links = listMemberLinks(deps.db, memberId).map((link) => ({
          id: link.id,
          host_name: link.host_name,
          username: link.username,
          status: link.status,
          source: link.source,
          expires_at: link.expires_at,
          disabled_at: link.disabled_at,
          disabled_reason: link.disabled_reason,
          last_seen_at: link.last_seen_at,
        }));
        return {
          server: links,
          available_hosts: configuredNames(),
        };
      },
    },

    {
      name: 'link_request_submit',
      title: '提交服务器账号绑定申请',
      description: '向管理员提交一条 Linux 服务器账号绑定申请，审批通过后即可查看对应主机数据并预约 GPU。',
      minRole: 'viewer',
      requiresMember: true,
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          host_name: { type: 'string', description: '主机名（可从 my_links.available_hosts 获取）' },
          username: { type: 'string', description: '该主机上的 Linux 用户名' },
          note: { type: 'string', description: '申请说明（可选）' },
        },
        required: ['host_name', 'username'],
        additionalProperties: false,
      },
      auditTarget: (args) => `${String(args['host_name'] ?? '')}/${String(args['username'] ?? '')}`,
      handler: (ctx, args) => {
        const memberId = requireMemberId(ctx);
        const hostName = reqString(args, 'host_name');
        const username = reqString(args, 'username');
        const hosts = configuredNames();
        if (hosts.length > 0 && !hosts.includes(hostName)) {
          throw new McpToolError('invalid_host', `主机 ${hostName} 不在平台配置列表中`, 400);
        }
        const request = createLinkRequest(deps.db, {
          memberId,
          hostName,
          username,
          note: optString(args, 'note'),
          createdBy: ctx.actor,
        });
        return { ok: true, request };
      },
    },

    {
      name: 'my_link_requests',
      title: '我的账号绑定申请列表',
      description: '查询当前成员提交的服务器账号绑定申请及审批状态。',
      minRole: 'viewer',
      requiresMember: true,
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['all', 'pending', 'approved', 'rejected'],
            description: '按状态过滤，默认 all',
          },
        },
        additionalProperties: false,
      },
      handler: (ctx, args) => {
        const memberId = requireMemberId(ctx);
        const status = (optString(args, 'status') ?? 'all') as 'all' | 'pending' | 'approved' | 'rejected';
        if (!['all', 'pending', 'approved', 'rejected'].includes(status)) {
          throw new McpToolError('invalid_argument', 'status 仅支持 all、pending、approved 或 rejected');
        }
        return { requests: listLinkRequests(deps.db, { memberId, status }) };
      },
    },

    // =========================================================================
    // Domain 4: GPU Reservations, Alerts & Tasks
    // =========================================================================
    {
      name: 'reservations_list',
      title: 'GPU 预约与额度查询',
      description: '查询 GPU 预约列表、各卡占用情况与预约额度使用。成员令牌返回本人视图；未绑定成员的运维/管理员令牌返回全集群预约总览。',
      minRole: 'viewer',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: (ctx) => {
        const memberId = ctx.scope.all ? ctx.principal.member_id : requireMemberId(ctx);
        return reservations(deps.db, deps.config, memberId, Date.now(), deps.eventBus?.live);
      },
    },

    {
      name: 'reservation_create',
      title: '创建 GPU 预约',
      description: '为指定主机和 GPU UUID 创建一段预约（未来 7 天内，时长 15–480 分钟）。保留额度、维护窗口与冲突校验。',
      minRole: 'viewer',
      requiresMember: true,
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string', description: '主机名' },
          uuid: { type: 'string', description: 'GPU UUID（可从 host_detail.live_gpus 或 reservations_list 获取）' },
          minutes: { type: 'integer', description: '预约时长（分钟，15 至 480）' },
          starts_at: {
            oneOf: [{ type: 'number' }, { type: 'string' }],
            description: '开始时间（毫秒时间戳或 ISO-8601 字符串，省略表示立即开始）',
          },
        },
        required: ['host', 'uuid', 'minutes'],
        additionalProperties: false,
      },
      auditTarget: (args) => `${String(args['host'] ?? '')}/${String(args['uuid'] ?? '').slice(0, 16)}`,
      handler: (ctx, args) => {
        const memberId = requireMemberId(ctx);
        const host = reqString(args, 'host');
        const uuid = reqString(args, 'uuid');
        const minutes = reqPositiveInt(args, 'minutes');
        const startsAt = parseStartsAt(args['starts_at']);
        const body: JsonObject = { action: 'reserve', host, uuid, minutes };
        if (startsAt !== undefined) body['starts_at'] = startsAt;
        return changeReservation(deps.db, deps.config, memberId, body, deps.eventBus?.live);
      },
    },

    {
      name: 'reservation_cancel',
      title: '取消 GPU 预约',
      description: '取消一条尚未结束的 GPU 预约。成员只能取消自己的预约；运维/管理员可取消任意预约。',
      minRole: 'viewer',
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'integer', description: '预约 ID' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      auditTarget: (args) => `reservation:${String(args['id'] ?? '')}`,
      handler: (ctx, args) => {
        const id = reqPositiveInt(args, 'id');
        const canCancelAny = ctx.scope.all && atLeast(ctx.principal.role, 'operator');
        const memberId = canCancelAny ? null : requireMemberId(ctx);
        return changeReservation(
          deps.db,
          deps.config,
          memberId,
          { action: 'cancel', id },
          deps.eventBus?.live,
        );
      },
    },

    {
      name: 'alerts_list',
      title: '告警列表查询',
      description: '按状态、主机与时间范围查询可见告警列表及计数。成员令牌仅返回与本人服务器账号相关的告警。',
      minRole: 'viewer',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['active', 'acknowledged', 'resolved', 'all'],
            description: '告警状态，默认 active',
          },
          host: { type: 'string', description: '按主机名过滤（可选）' },
          range: {
            type: 'string',
            enum: ['24h', '7d', '30d'],
            description: '时间范围（可选）',
          },
          limit: { type: 'integer', description: '返回条数上限（1–200，默认 50）' },
        },
        additionalProperties: false,
      },
      auditTarget: (args) => String(args['host'] ?? args['status'] ?? 'active'),
      handler: (ctx, args) => {
        const status = optString(args, 'status') ?? 'active';
        if (!['active', 'acknowledged', 'resolved', 'all'].includes(status)) {
          throw new McpToolError('invalid_argument', 'status 仅支持 active、acknowledged、resolved 或 all');
        }
        const host = optString(args, 'host');
        if (host && !isHostVisible(ctx.scope, host)) {
          throw new McpToolError('forbidden', `无权查看主机 ${host} 的告警`, 403);
        }
        const range = optString(args, 'range');
        let since: Date | null = null;
        if (range) {
          const hours = ALERT_RANGE_HOURS[range];
          if (!hours) throw new McpToolError('invalid_argument', 'range 仅支持 24h、7d 或 30d');
          since = new Date(Date.now() - hours * 3600 * 1000);
        }
        const limit = optInt(args, 'limit', 50, 1, 200);
        const tz = readTimezone(deps);
        const fingerprints = ctx.scope.all ? null : memberAlertFingerprints(ctx.scope);
        const hostList = host ? [host] : (ctx.scope.all ? null : [...ctx.scope.hosts]);

        const rows = filterVisibleHosts(
          ctx.scope,
          listAlerts(deps.db, {
            status: status === 'all' ? null : status,
            since,
            hosts: hostList,
            fingerprints,
            limit,
          }),
          (row) => row.host_name ?? '',
        );
        const counts = countAlertsByStatus(deps.db, {
          since,
          hosts: hostList,
          fingerprints,
        });
        return {
          counts,
          alerts: rows.map((row) => sanitizeAlert(row, tz)),
        };
      },
    },

    {
      name: 'alert_ack',
      title: '确认告警',
      description: '将一条活跃告警标记为已确认（acknowledged），可附加处理备注。成员仅可确认本人可见告警。',
      minRole: 'viewer',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          alert_id: { type: 'integer', description: '告警 ID' },
          note: { type: 'string', description: '确认备注（可选）' },
        },
        required: ['alert_id'],
        additionalProperties: false,
      },
      auditTarget: (args) => `alert:${String(args['alert_id'] ?? '')}`,
      handler: (ctx, args) => {
        const alertId = reqPositiveInt(args, 'alert_id');
        const alert = getAlert(deps.db, alertId);
        if (!alert) throw new McpToolError('not_found', `告警 #${alertId} 不存在`, 404);
        if (!isAlertVisible(ctx.scope, alert)) {
          throw new McpToolError('forbidden', `无权操作告警 #${alertId}`, 403);
        }
        const changed = acknowledgeAlert(deps.db, alertId, {
          by: ctx.actor,
          note: optString(args, 'note'),
        });
        return { ok: true, changed, alert_id: alert.id };
      },
    },

    {
      name: 'alert_note',
      title: '修改告警备注',
      description: '为可见告警添加或更新处理备注。',
      minRole: 'viewer',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          alert_id: { type: 'integer', description: '告警 ID' },
          note: { type: 'string', description: '备注内容（允许空字符串清空）' },
        },
        required: ['alert_id', 'note'],
        additionalProperties: false,
      },
      auditTarget: (args) => `alert:${String(args['alert_id'] ?? '')}`,
      handler: (ctx, args) => {
        const alertId = reqPositiveInt(args, 'alert_id');
        if (typeof args['note'] !== 'string') {
          throw new McpToolError('invalid_argument', '参数 note 必须为字符串');
        }
        const alert = getAlert(deps.db, alertId);
        if (!alert) throw new McpToolError('not_found', `告警 #${alertId} 不存在`, 404);
        if (!isAlertVisible(ctx.scope, alert)) {
          throw new McpToolError('forbidden', `无权操作告警 #${alertId}`, 403);
        }
        const trimmed = args['note'].trim();
        setAlertNote(deps.db, alertId, trimmed === '' ? null : trimmed);
        return { ok: true, alert_id: alert.id, note: trimmed === '' ? null : trimmed };
      },
    },

    {
      name: 'alert_resolve',
      title: '解决告警',
      description: '将告警标记为已解决（resolved），需要 operator 或 admin 角色。',
      minRole: 'operator',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          alert_id: { type: 'integer', description: '告警 ID' },
          note: { type: 'string', description: '解决说明（可选）' },
        },
        required: ['alert_id'],
        additionalProperties: false,
      },
      auditTarget: (args) => `alert:${String(args['alert_id'] ?? '')}`,
      handler: (ctx, args) => {
        const alertId = reqPositiveInt(args, 'alert_id');
        const alert = getAlert(deps.db, alertId);
        if (!alert) throw new McpToolError('not_found', `告警 #${alertId} 不存在`, 404);
        const changed = resolveAlert(deps.db, alertId, {
          by: ctx.actor,
          note: optString(args, 'note'),
        });
        return { ok: true, changed, alert_id: alert.id };
      },
    },

    {
      name: 'tasks_list',
      title: '定时任务状态列表',
      description: '查看内置定时任务的调度配置、运行状态、最近执行耗时、成功/失败次数。需要 operator 或 admin 角色。',
      minRole: 'operator',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: () => {
        const scheduler = resolveScheduler(deps);
        const summaries = buildTaskSummaries(deps.db, scheduler);
        const catalog = buildTaskCatalog(deps.db, deps.config);
        const summaryByName = new Map(summaries.map((item) => [item.name, item] as const));
        const tasks = catalog.items.map((item) => {
          const runtime = summaryByName.get(item.name);
          return {
            name: item.name,
            label: item.label,
            group: item.group,
            enabled: item.enabled,
            availability: item.availability,
            reason: item.reason,
            schedule: runtime?.schedule ?? item.schedule.label,
            next_run_at: runtime?.next_run_at ?? null,
            running: runtime?.running ?? false,
            last_run_at: runtime?.last_run_at ?? null,
            last_ok: runtime?.last_ok ?? null,
            last_duration_ms: runtime?.last_duration_ms ?? null,
            last_error: runtime?.last_error ?? null,
            run_count: runtime?.run_count ?? 0,
            failure_count: runtime?.failure_count ?? 0,
          };
        });
        return {
          scheduler_active: scheduler !== null,
          timezone: catalog.timezone,
          total: tasks.length,
          tasks,
        };
      },
    },

    {
      name: 'task_run',
      title: '立即触发定时任务',
      description: '手动立即执行指定的内置定时任务（单实例防并发）。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '定时任务名称（可从 tasks_list 获取）' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      auditTarget: (args) => String(args['name'] ?? ''),
      handler: async (_ctx, args) => {
        const name = reqString(args, 'name');
        const scheduler = resolveScheduler(deps);
        if (!scheduler) {
          throw new McpToolError('scheduler_unavailable', '调度器尚未启动', 503);
        }
        const { runId } = await scheduler.runTaskNow(name);
        return { ok: true, name, run_id: runId };
      },
    },

    // =========================================================================
    // Domain 5: Admin User / Member / Binding / Claim Management
    // =========================================================================
    {
      name: 'admin_web_users_list',
      title: '平台账号列表（管理员）',
      description: '列出所有平台登录账号及其角色、范围、关联成员与停用/到期状态（不含密码）。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          role: { type: 'string', enum: ['viewer', 'operator', 'admin'], description: '按角色过滤（可选）' },
          disabled: { type: 'boolean', description: '按是否停用过滤（可选）' },
          query: { type: 'string', description: '按用户名关键词过滤（可选）' },
        },
        additionalProperties: false,
      },
      handler: (_ctx, args) => {
        const roleFilter = optString(args, 'role');
        const disabledFilter = optBool(args, 'disabled');
        const query = optString(args, 'query')?.toLowerCase();
        const users = listWebUsers(deps.db).filter((u) => {
          if (roleFilter && u.role !== roleFilter) return false;
          if (disabledFilter !== undefined && (u.disabled !== 0) !== disabledFilter) return false;
          if (query && !u.username.toLowerCase().includes(query)) return false;
          return true;
        });
        return { total: users.length, users };
      },
    },

    {
      name: 'admin_web_user_update',
      title: '更新平台账号状态与角色（管理员）',
      description: '修改平台账号的角色、可见范围、停用状态、关联成员或到期时间（不支持通过 MCP 读取或重置密码）。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          user_id: { type: 'integer', description: '平台账号 ID' },
          role: { type: 'string', enum: ['viewer', 'operator', 'admin'], description: '新角色（可选）' },
          scope: { type: 'string', enum: ['self', 'all'], description: '可见范围（可选）' },
          disabled: { type: 'boolean', description: '是否停用（可选）' },
          member_id: { type: ['integer', 'null'], description: '关联成员 ID 或 null 解绑（可选）' },
          expires_at: { type: ['string', 'null'], description: '到期日期 YYYY-MM-DD 或 null 清除（可选）' },
        },
        required: ['user_id'],
        additionalProperties: false,
      },
      auditTarget: (args) => `web_user:${String(args['user_id'] ?? '')}`,
      handler: (_ctx, args) => {
        const userId = reqPositiveInt(args, 'user_id');
        const updated = updateWebUser(deps.db, userId, {
          role: args['role'],
          scope: args['scope'],
          disabled: args['disabled'],
          memberId: args['member_id'],
          expiresAt: args['expires_at'],
        });
        reconcileMemberLinks(deps.db);
        return { ok: true, user: updated };
      },
    },

    {
      name: 'admin_members_list',
      title: '实验室成员列表（管理员）',
      description: '查询实验室成员档案及其已配置的服务器用户名别名。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          identity: {
            type: 'string',
            enum: ['student', 'teacher', 'external', 'other'],
            description: '按身份过滤（可选）',
          },
          cohort: { type: 'string', description: '按届别过滤（可选）' },
          research_group: { type: 'string', description: '按课题组过滤（可选）' },
          query: { type: 'string', description: '按姓名/学号/邮箱关键词过滤（可选）' },
        },
        additionalProperties: false,
      },
      handler: (_ctx, args) => {
        const identity = optString(args, 'identity');
        const allowed = new Set(['student', 'teacher', 'external', 'other']);
        const members = listMembers(deps.db, {
          identity: identity && allowed.has(identity)
            ? (identity as 'student' | 'teacher' | 'external' | 'other')
            : null,
          cohort: optString(args, 'cohort') ?? '',
          researchGroup: optString(args, 'research_group') ?? '',
          query: optString(args, 'query') ?? '',
        }).map((m) => ({
          ...m,
          usernames: listMemberUsernames(deps.db, m.id),
        }));
        return { total: members.length, members };
      },
    },

    {
      name: 'admin_member_create',
      title: '新建实验室成员（管理员）',
      description: '创建实验室成员档案，可同时登记服务器用户名别名并自动触发主机账号匹配。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          display_name: { type: 'string', description: '显示名称（姓名）' },
          email: { type: 'string', description: '邮箱（可选）' },
          student_id: { type: 'string', description: '学号/工号（可选）' },
          identity: { type: 'string', enum: ['student', 'teacher', 'external', 'other'], description: '身份（可选）' },
          cohort: { type: 'string', description: '届别（可选）' },
          research_group: { type: 'string', description: '课题组（可选）' },
          note: { type: 'string', description: '备注（可选）' },
          server_usernames: {
            type: 'array',
            items: { type: 'string' },
            description: '关联的 Linux 服务器用户名列表（可选）',
          },
        },
        required: ['display_name'],
        additionalProperties: false,
      },
      auditTarget: (args) => String(args['display_name'] ?? ''),
      handler: (_ctx, args) => {
        const displayName = reqString(args, 'display_name');
        const result = deps.db.transaction(() => {
          const member = createMember(deps.db, {
            displayName,
            email: args['email'],
            studentId: args['student_id'],
            identity: args['identity'],
            cohort: args['cohort'],
            researchGroup: args['research_group'],
            note: args['note'],
          });
          const conflicts: string[] = [];
          if (Array.isArray(args['server_usernames']) && args['server_usernames'].length > 0) {
            const added = addUsernameAliases(deps.db, member.id, args['server_usernames']);
            conflicts.push(...added.conflicts);
          }
          reconcileMemberLinks(deps.db);
          return {
            ok: true,
            member,
            usernames: listMemberUsernames(deps.db, member.id),
            conflicts,
          };
        })();
        return result;
      },
    },

    {
      name: 'admin_member_update',
      title: '更新实验室成员信息（管理员）',
      description: '更新成员档案、启停状态或同步其服务器用户名别名，并重新匹配主机账号。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          member_id: { type: 'integer', description: '成员 ID' },
          display_name: { type: 'string' },
          email: { type: 'string' },
          student_id: { type: 'string' },
          status: { type: 'string', enum: ['active', 'disabled'] },
          identity: { type: 'string', enum: ['student', 'teacher', 'external', 'other'] },
          cohort: { type: 'string' },
          research_group: { type: 'string' },
          note: { type: 'string' },
          server_usernames: {
            type: 'array',
            items: { type: 'string' },
            description: '完整替换该成员的服务器用户名别名列表（传空数组将清空别名）',
          },
        },
        required: ['member_id'],
        additionalProperties: false,
      },
      auditTarget: (args) => `member:${String(args['member_id'] ?? '')}`,
      handler: (ctx, args) => {
        const memberId = reqPositiveInt(args, 'member_id');
        return deps.db.transaction(() => {
          const member = updateMember(deps.db, memberId, {
            actor: ctx.actor,
            displayName: args['display_name'],
            email: args['email'],
            studentId: args['student_id'],
            status: args['status'],
            identity: args['identity'],
            cohort: args['cohort'],
            researchGroup: args['research_group'],
            note: args['note'],
          });
          const conflicts: string[] = [];
          if (args['server_usernames'] !== undefined) {
            const synced = syncUsernameAliases(deps.db, memberId, args['server_usernames']);
            conflicts.push(...synced.conflicts);
          }
          reconcileMemberLinks(deps.db);
          return {
            ok: true,
            member,
            usernames: listMemberUsernames(deps.db, memberId),
            conflicts,
          };
        })();
      },
    },

    {
      name: 'admin_member_links_list',
      title: '服务器账号绑定清单（管理员）',
      description: '查看各主机的 Linux 账号与实验室成员的绑定关系（含未匹配/冲突统计）。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['all', 'unmatched', 'auto', 'confirmed', 'conflict', 'ignored', 'attention'],
            description: '按状态过滤，attention 表示未匹配+冲突，默认 all',
          },
          host: { type: 'string', description: '按主机名过滤（可选）' },
        },
        additionalProperties: false,
      },
      handler: (_ctx, args) => {
        const requested = optString(args, 'status') ?? 'all';
        const allowed = new Set(['all', 'unmatched', 'auto', 'confirmed', 'conflict', 'ignored', 'attention']);
        if (!allowed.has(requested)) {
          throw new McpToolError('invalid_argument', '无效的 status 参数');
        }
        const host = optString(args, 'host') ?? '';
        const links = listServerAccountLinks(deps.db, {
          status: (requested === 'attention' || requested === 'all' ? 'all' : requested) as
            | 'all' | 'unmatched' | 'auto' | 'confirmed' | 'conflict' | 'ignored',
          host,
        });
        const filtered = requested === 'attention'
          ? links.filter((l) => l.status === 'unmatched' || l.status === 'conflict')
          : links;
        return {
          total: filtered.length,
          counts: countServerAccountLinks(deps.db, { host }),
          links: filtered,
        };
      },
    },

    {
      name: 'admin_member_link_bind',
      title: '手动绑定服务器账号到成员（管理员）',
      description: '将指定主机上的 Linux 用户名手动绑定到指定实验室成员。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          host_name: { type: 'string', description: '主机名' },
          username: { type: 'string', description: 'Linux 用户名' },
          member_id: { type: 'integer', description: '成员 ID' },
        },
        required: ['host_name', 'username', 'member_id'],
        additionalProperties: false,
      },
      auditTarget: (args) => `${String(args['host_name'] ?? '')}/${String(args['username'] ?? '')}->${String(args['member_id'] ?? '')}`,
      handler: (ctx, args) => {
        const hostName = reqString(args, 'host_name');
        const username = reqString(args, 'username');
        const memberId = reqPositiveInt(args, 'member_id');
        const link = linkAccountToMember(deps.db, hostName, username, memberId, ctx.actor);
        return { ok: true, link };
      },
    },

    {
      name: 'admin_link_requests_list',
      title: '账号绑定审批队列（管理员）',
      description: '查看成员提交的服务器账号绑定申请队列。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['pending', 'approved', 'rejected', 'all'],
            description: '按状态过滤，默认 pending',
          },
          host: { type: 'string', description: '按主机名过滤（可选）' },
        },
        additionalProperties: false,
      },
      handler: (_ctx, args) => {
        const requested = optString(args, 'status') ?? 'pending';
        if (!['pending', 'approved', 'rejected', 'all'].includes(requested)) {
          throw new McpToolError('invalid_argument', '无效的 status 参数');
        }
        const requests = listLinkRequests(deps.db, {
          status: requested as 'pending' | 'approved' | 'rejected' | 'all',
          host: optString(args, 'host') ?? '',
        });
        return { total: requests.length, requests };
      },
    },

    {
      name: 'admin_link_request_decide',
      title: '审批服务器账号绑定申请（管理员）',
      description: '批准（approve）或驳回（reject）一条成员的服务器账号绑定申请。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          request_id: { type: 'integer', description: '申请 ID' },
          decision: { type: 'string', enum: ['approve', 'reject'], description: '审批决定' },
          note: { type: 'string', description: '处理备注（可选）' },
        },
        required: ['request_id', 'decision'],
        additionalProperties: false,
      },
      auditTarget: (args) => `link_request:${String(args['request_id'] ?? '')}:${String(args['decision'] ?? '')}`,
      handler: (ctx, args) => {
        const requestId = reqPositiveInt(args, 'request_id');
        const decision = reqString(args, 'decision');
        const note = optString(args, 'note');
        if (decision === 'approve') {
          const result = approveLinkRequest(deps.db, requestId, ctx.actor, note);
          return { ok: true, request: result.request, link: result.link };
        }
        if (decision === 'reject') {
          const request = rejectLinkRequest(deps.db, requestId, ctx.actor, note);
          return { ok: true, request };
        }
        throw new McpToolError('invalid_argument', 'decision 必须为 approve 或 reject');
      },
    },

    {
      name: 'admin_container_claims_list',
      title: '容器认领审批队列（管理员）',
      description: '查看成员提交的 Docker 容器认领/释放申请队列。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['pending', 'approved', 'rejected', 'withdrawn', 'all'],
            description: '按状态过滤，默认 pending',
          },
          host: { type: 'string', description: '按主机名过滤（可选）' },
        },
        additionalProperties: false,
      },
      handler: (_ctx, args) => {
        const requested = optString(args, 'status') ?? 'pending';
        if (!['pending', 'approved', 'rejected', 'withdrawn', 'all'].includes(requested)) {
          throw new McpToolError('invalid_argument', '无效的 status 参数');
        }
        const claims = listClaims(deps.db, {
          status: requested as ContainerClaimStatus | 'all',
          host: optString(args, 'host') ?? '',
        }).map(claimProjection);
        return { total: claims.length, claims };
      },
    },

    {
      name: 'admin_container_claim_decide',
      title: '审批容器认领申请（管理员）',
      description: '批准（approve）或驳回（reject）一条容器认领/释放申请；批准认领时会校验主机实例与实时容器清单。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          claim_id: { type: 'integer', description: '申请 ID' },
          decision: { type: 'string', enum: ['approve', 'reject'], description: '审批决定' },
          reason: { type: 'string', description: '审批说明（可选）' },
        },
        required: ['claim_id', 'decision'],
        additionalProperties: false,
      },
      auditTarget: (args) => `container_claim:${String(args['claim_id'] ?? '')}:${String(args['decision'] ?? '')}`,
      handler: (ctx, args) => {
        const claimId = reqPositiveInt(args, 'claim_id');
        const decision = reqString(args, 'decision');
        const reason = optString(args, 'reason');
        if (decision === 'reject') {
          const rejected = rejectClaim(deps.db, claimId, ctx.actor, reason);
          return { ok: true, claim: claimProjection(rejected) };
        }
        if (decision !== 'approve') {
          throw new McpToolError('invalid_argument', 'decision 必须为 approve 或 reject');
        }
        const claim = getClaim(deps.db, claimId);
        if (!claim) {
          throw new McpToolError('not_found', `申请 #${claimId} 不存在`, 404);
        }
        let currentName: string | null = null;
        if (claim.kind === 'claim') {
          const snapshot = snapshotFor(claim.host_name);
          if (!isFreshCatalog(snapshot) || !snapshot) {
            throw new McpToolError('catalog_unavailable', '当前容器清单不可用或已过期，无法完成审批', 409);
          }
          if (!claim.host_instance || snapshot.instance !== claim.host_instance) {
            throw new McpToolError('host_instance_changed', '主机实例已变化，请重新提交认领', 409);
          }
          const found = snapshot.containers.find(
            (entry) => String(entry.id).toLowerCase() === claim.container_id.toLowerCase(),
          );
          if (!found) {
            throw new McpToolError('container_not_found', '容器已不在运行列表中', 409);
          }
          currentName = found.name;
        }
        const approved = approveClaim(deps.db, claimId, ctx.actor, { note: reason, currentName });
        return { ok: true, claim: claimProjection(approved) };
      },
    },

    {
      name: 'admin_lifecycle_summary',
      title: '账号生命周期巡检（管理员）',
      description: '统计并列出孤立、已过期、即将过期、停用、休眠或长期未见的服务器与平台账号。需要 admin 角色。',
      minRole: 'admin',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['all', 'orphaned', 'expired', 'expiring', 'disabled', 'dormant', 'stale'],
            description: '按生命周期状态过滤，默认 all',
          },
          stale_days: { type: 'integer', description: '长期未见阈值（天，默认 90）' },
          dormant_days: { type: 'integer', description: '休眠阈值（天，默认 180）' },
          expiring_days: { type: 'integer', description: '即将过期提前天数（默认 30）' },
        },
        additionalProperties: false,
      },
      handler: (_ctx, args) => {
        const requested = optString(args, 'status') ?? 'all';
        const allowed = new Set<LifecycleStatus>([
          'all', 'orphaned', 'expired', 'expiring', 'disabled', 'dormant', 'stale',
        ]);
        if (!allowed.has(requested as LifecycleStatus)) {
          throw new McpToolError('invalid_argument', '无效的 status 参数');
        }
        const staleDays = optInt(args, 'stale_days', 90, 1, 3650);
        const dormantDays = optInt(args, 'dormant_days', 180, 1, 3650);
        const expiringDays = optInt(args, 'expiring_days', 30, 1, 365);
        return {
          summary: accountLifecycleSummary(deps.db, { staleDays, dormantDays, expiringDays }),
          accounts: listLifecycleAccounts(deps.db, {
            status: requested as LifecycleStatus,
            staleDays,
            dormantDays,
            expiringDays,
          }),
        };
      },
    },
  ];
}
