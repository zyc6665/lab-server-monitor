/**
 * 任务配置编辑器（task settings）——任务中心的保存 / 预览 / 版本控制。
 *
 * 目录（`runtime/task-catalog.ts`）描述每个任务可编辑的参数及其 settings 落点。
 * 本模块把它们变成可执行的保存链：
 *
 * - `normalizeSchedule` 把编辑器提交的调度插画成标准化结构（非法值抛
 *   {@link TaskConfigError}，status 400）。
 * - `nextRunsUtc` 用实验室时区算出未来三次触发（纯函数，预览零写入）。
 * - `applyTaskConfig` 用目录白名单校验参数、检测 stale revision（409）、把
 *   变更映射回 settings 分区（`saveSection`）并在事务内原子写入与审计。
 *
 * 兼容原则：monitoring / alerts / report / user_monitoring / disk_health 的既有
 * 权威字段保持不变；旧设置页保存其他字段后，任务参数仍按目录字段生效。
 */
import type { AppConfig } from '../config/config';
import { SETTINGS_SCHEMA } from '../config/schema';
import { loadAppSettings, saveAppSettings } from '../storage/settings';
import { recordConfigHistory } from '../storage/config-history';
import { normalizeDt, parseHhmm, toLocalWall } from '../runtime/schedule-time';
import { buildTaskCatalog, type TaskCatalogItem, type TaskField } from '../runtime/task-catalog';

type SqliteDatabase = import('better-sqlite3').Database;

const MS_DAY = 86_400_000;
const MINUTE = 60_000;

/** 配置校验 / 冲突错误，带 HTTP status。 */
export class TaskConfigError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string = 'invalid_task_config',
  ) {
    super(message);
    this.name = 'TaskConfigError';
  }
}

/** 标准化调度结构（编辑器提交 → 校验）。 */
export interface NormalizedSchedule {
  kind: 'interval' | 'daily' | 'weekly' | 'monthly' | 'off';
  interval_seconds?: number;
  hhmm?: string;
  weekday?: number;
  day_of_month?: number;
}

/** 编辑器提交的配置。 */
export interface TaskConfigInput {
  revision?: string;
  enabled?: boolean;
  schedule?: Record<string, unknown>;
  parameters?: Record<string, number | string | boolean>;
}

/** 保存结果。 */
export interface TaskConfigResult {
  ok: true;
  revision: string;
  name: string;
  normalized: NormalizedSchedule;
  next_runs_utc: number[];
  dependency: { availability: TaskCatalogItem['availability']; reason: string };
  restarted: boolean;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : String(value ?? fallback);
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 校验 HH:MM 文本并返回规范化 "HH:MM"。 */
function parseTimeInput(value: unknown, field: string): string {
  const text = asString(value, '').trim();
  try {
    const { h, m } = parseHhmm(text);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  } catch {
    throw new TaskConfigError(400, `${field} 须为合法的 HH:MM 时间`, 'invalid_schedule');
  }
}

const WEEKDAY_MIN = 0;
const WEEKDAY_MAX = 6;

/** 校验 weekday（周一=0 … 周日=6）。 */
function parseWeekday(value: unknown, field = '星期'): number {
  const n = asFiniteNumber(value);
  if (n === undefined || !Number.isInteger(n) || n < WEEKDAY_MIN || n > WEEKDAY_MAX) {
    throw new TaskConfigError(400, `${field} 须为 0–6（周一=0）`, 'invalid_schedule');
  }
  return n;
}

/** 校验 interval 秒数（下限 60s）。 */
function parseInterval(value: unknown, fallback = 600): number {
  const n = asFiniteNumber(value);
  if (n === undefined) return fallback;
  return Math.max(60, Math.round(n));
}

/** 校验月报 day_of_month 1–28。 */
function parseDayOfMonth(value: unknown, fallback = 1): number {
  const n = asFiniteNumber(value);
  if (n === undefined) return fallback;
  if (!Number.isInteger(n) || n < 1 || n > 28) {
    throw new TaskConfigError(400, '月报日期须为 1–28', 'invalid_schedule');
  }
  return n;
}

/**
 * 标准化 + 校验编辑器提交的调度。
 *
 * 非法 kind / weekday / 时间 / 日期抛 400。interval 秒数下限 60 秒。
 */
export function normalizeSchedule(input: unknown): NormalizedSchedule {
  if (input === null || typeof input !== 'object') {
    throw new TaskConfigError(400, '缺少调度配置', 'invalid_schedule');
  }
  const raw = input as Record<string, unknown>;
  const kind = asString(raw['kind'], '');
  switch (kind) {
    case 'interval':
    case 'off':
      return {
        kind,
        interval_seconds: kind === 'interval' ? parseInterval(raw['interval_seconds']) : undefined,
      };
    case 'daily': {
      const hhmm = parseTimeInput(raw['hhmm'], '时间');
      return { kind, hhmm };
    }
    case 'weekly': {
      const weekday = parseWeekday(raw['weekday']);
      const hhmm = parseTimeInput(raw['hhmm'], '时间');
      return { kind, weekday, hhmm };
    }
    case 'monthly': {
      const day = parseDayOfMonth(raw['day_of_month']);
      const hhmm = parseTimeInput(raw['hhmm'], '时间');
      return { kind, day_of_month: day, hhmm };
    }
    default:
      throw new TaskConfigError(400, `未知调度类型：${kind}`, 'invalid_schedule');
  }
}

/** 本地（civil）日历日期的构造。 */
function civilDate(year: number, monthIndex: number, day: number, hhmm: string): Date {
  const { h, m } = parseHhmm(hhmm);
  return new Date(Date.UTC(year, monthIndex, day, h, m, 0, 0));
}

/** 计算 `now` 之后（不含等于）的下一次本地日历触发。 */
function nextDaily(nowLocal: Date, hhmm: string): Date {
  const target = civilDate(nowLocal.getUTCFullYear(), nowLocal.getUTCMonth(), nowLocal.getUTCDate(), hhmm);
  return target.getTime() > nowLocal.getTime() ? target : new Date(target.getTime() + MS_DAY);
}

function nextWeekly(nowLocal: Date, weekday: number, hhmm: string): Date {
  const pythonWeekday = (nowLocal.getUTCDay() + 6) % 7;
  const daysAhead = (((weekday - pythonWeekday) % 7) + 7) % 7;
  let target = civilDate(
    nowLocal.getUTCFullYear(),
    nowLocal.getUTCMonth(),
    nowLocal.getUTCDate() + daysAhead,
    hhmm,
  );
  if (target.getTime() <= nowLocal.getTime()) {
    target = new Date(target.getTime() + 7 * MS_DAY);
  }
  return target;
}

function nextMonthly(nowLocal: Date, day: number, hhmm: string): Date {
  const candidate = (year: number, monthIndex: number): Date =>
    new Date(Date.UTC(year, monthIndex, Math.min(day, daysInMonth(year, monthIndex))) + hhmmToMs(hhmm));
  function daysInMonth(year: number, monthIndex: number): number {
    return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  }
  function hhmmToMs(value: string): number {
    const { h, m } = parseHhmm(value);
    return (h * 60 + m) * MINUTE;
  }
  let target = candidate(nowLocal.getUTCFullYear(), nowLocal.getUTCMonth());
  if (target.getTime() <= nowLocal.getTime()) {
    const year = nowLocal.getUTCMonth() === 11 ? nowLocal.getUTCFullYear() + 1 : nowLocal.getUTCFullYear();
    const month = (nowLocal.getUTCMonth() + 1) % 12;
    target = candidate(year, month);
  }
  return target;
}

/**
 * 未来 `count` 次触发时刻（UTC epoch ms）。
 *
 * interval：now + k*interval。daily/weekly/monthly：在当前时区日历域的连续
 * 下一次，投影回真实 UTC。off：无触发（空数组）。
 */
export function nextRunsUtc(
  schedule: NormalizedSchedule,
  tz: string,
  now: Date,
  count = 3,
): number[] {
  if (count <= 0) return [];
  const nowLocal = toLocalWall(now, tz);
  if (schedule.kind === 'off') return [];
  if (schedule.kind === 'interval') {
    const seconds = schedule.interval_seconds ?? 600;
    return Array.from({ length: count }, (_, k) => now.getTime() + (k + 1) * seconds * 1000);
  }
  const results: number[] = [];
  let cursor = nowLocal;
  for (let i = 0; i < count; i++) {
    let next: Date;
    switch (schedule.kind) {
      case 'daily':
        next = nextDaily(cursor, schedule.hhmm!);
        break;
      case 'weekly':
        next = nextWeekly(cursor, schedule.weekday!, schedule.hhmm!);
        break;
      case 'monthly':
        next = nextMonthly(cursor, schedule.day_of_month!, schedule.hhmm!);
        break;
      default:
        return results;
    }
    results.push(normalizeDt(next, tz).getTime());
    cursor = new Date(normalizeDt(next, tz));
    cursor = toLocalWall(cursor, tz);
  }
  return results;
}

/** 从目录中取一项任务；未知名字抛 404 型错误。 */
function requireCatalogItem(db: SqliteDatabase, config: AppConfig, name: string): TaskCatalogItem {
  const catalog = buildTaskCatalog(db, config);
  const item = catalog.items.find((entry) => entry.name === name);
  if (!item) {
    throw new TaskConfigError(404, `未知任务：${name}`, 'unknown_task');
  }
  return item;
}

/** 用当前目录算出 revision（与目录保持一致）。 */
function currentRevision(db: SqliteDatabase, config: AppConfig): string {
  return buildTaskCatalog(db, config).revision;
}

/** 把参数名解析成目录字段；未知参数抛 400。 */
function requireField(item: TaskCatalogItem, key: string): TaskField {
  const field = item.parameters.find((entry) => entry.key === key);
  if (!field) {
    throw new TaskConfigError(400, `未知参数：${key}`, 'unknown_parameter');
  }
  return field;
}

/** 校验 + 转换一个参数值到目录字段声明的类型。 */
function coerceField(field: TaskField, raw: unknown): number | string | boolean {
  switch (field.type) {
    case 'number': {
      const value = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(value)) {
        throw new TaskConfigError(400, `${field.label} 须为数字`, 'invalid_parameter');
      }
      if (field.min !== undefined && value < field.min) {
        throw new TaskConfigError(400, `${field.label} 不能小于 ${field.min}`, 'invalid_parameter');
      }
      if (field.max !== undefined && value > field.max) {
        throw new TaskConfigError(400, `${field.label} 不能大于 ${field.max}`, 'invalid_parameter');
      }
      return field.step && field.step % 1 === 0 ? Math.round(value) : value;
    }
    case 'boolean':
      if (typeof raw !== 'boolean') return raw === 'true' || raw === '1';
      return raw;
    case 'select': {
      const text = asString(raw);
      const options = field.options ?? [];
      if (options.length > 0 && !options.includes(text)) {
        throw new TaskConfigError(400, `${field.label} 不在允许值内`, 'invalid_parameter');
      }
      return text;
    }
    default:
      return asString(raw);
  }
}

/** 为一次保存构造分区载荷并返回变更键。 */
function buildSectionPayload(
  item: TaskCatalogItem,
  parameters: Record<string, number | string | boolean>,
): Map<string, { section: string; path: string[]; value: number | string | boolean }> {
  const writes = new Map<string, { section: string; path: string[]; value: number | string | boolean }>();
  for (const [key, raw] of Object.entries(parameters)) {
    const field = requireField(item, key);
    const value = coerceField(field, raw);
    writes.set(key, { section: field.section, path: field.path, value });
  }
  return writes;
}

/** 把 `{path, value}` 应用进分区 payload（深合并）。 */
function applyAtPath(payload: Record<string, unknown>, path: string[], value: unknown): void {
  let cursor = payload;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i];
    if (typeof cursor[key] !== 'object' || cursor[key] === null) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[path[path.length - 1]] = value;
}

/**
 * 保存任务配置：校验 revision（stale → 409）、参数白名单、调度标准化，然后
 * 在单个事务内把每个分区写入并记录审计。返回新 revision 与下三次触发。
 *
 * @param changedBy 审计操作者（session 用户名，或 'admin'）。
 */
export function applyTaskConfig(
  db: SqliteDatabase,
  config: AppConfig,
  name: string,
  input: TaskConfigInput,
  changedBy = 'admin',
): TaskConfigResult {
  const item = requireCatalogItem(db, config, name);
  const before = beforeRevision(db, config);

  // 1. 调度校验（并按 SETTINGS_SCHEMA 约束对应字段的上下界，避免绕过设置页校验）。
  const normalized = input.schedule === undefined
    ? scheduleFromItem(item)
    : normalizeSchedule(input.schedule);
  if (input.schedule !== undefined && normalized.kind === 'interval' && normalized.interval_seconds !== undefined) {
    const target = SCHEDULE_PATHS[name];
    if (target && target.kind === 'interval' && target.path.length === 1) {
      const spec = SETTINGS_SCHEMA[target.section]?.fields[target.path[0]];
      if (spec) {
        const label = spec.label ?? target.path[0];
        if (spec.min !== undefined && normalized.interval_seconds < spec.min) {
          throw new TaskConfigError(400, `${label} 不能小于 ${spec.min} 秒`, 'invalid_schedule');
        }
        if (spec.max !== undefined && normalized.interval_seconds > spec.max) {
          throw new TaskConfigError(400, `${label} 不能大于 ${spec.max} 秒`, 'invalid_schedule');
        }
      }
    }
  }

  // 2. stale revision 检测。
  const incoming = asString(input.revision, '');
  if (incoming !== '' && incoming !== before) {
    throw new TaskConfigError(409, '配置已被其他管理员修改，请刷新后重试', 'stale_revision');
  }

  // 3. 参数校验。
  const writes = buildSectionPayload(item, input.parameters ?? {});

  // 4. 事务内写分区 + 审计。
  db.transaction(() => {
    const pending = new Map<string, { section: string; payload: Record<string, unknown> }>();
    const changedKeys: string[] = [];
    const stageWrite = (section: string, path: string[], value: unknown, key: string): void => {
      const existing = pending.get(section);
      const payload = existing
        ? structuredClone(existing.payload)
        : structuredClone(loadAppSettings(db)[section] ?? {});
      applyAtPath(payload, path, value);
      pending.set(section, { section, payload });
      changedKeys.push(key);
    };
    for (const [key, write] of writes) {
      stageWrite(write.section, write.path, write.value, key);
    }
    if (input.schedule !== undefined) {
      const scheduleWrites = applySchedule(name, normalized);
      for (const write of scheduleWrites) {
        stageWrite(write.section, write.path, write.value, write.path.join('.'));
      }
    }
    for (const { section, payload } of pending.values()) {
      saveAppSettings(db, section, payload);
    }
    if (changedKeys.length > 0) {
      recordConfigHistory(db, {
        section: `tasks:${name}`,
        changedKeys: Array.from(new Set(changedKeys)),
        changedBy,
      });
    }
    // 5. 持久化 enabled / schedule 覆盖：只有任务支持启停且目录字段已持久化时，
    //    把 enabled 写回相关分区。这里 enabled 已体现在目录的字段加载里——对
    //    toggleable 任务写回其所属分区的 enabled 字段。
    if (input.enabled !== undefined && item.toggleable) {
      applyToggle(db, item, input.enabled, changedBy);
    }
  })();

  const after = buildTaskCatalog(db, config);
  const refreshed = after.items.find((entry) => entry.name === name)!;
  return {
    ok: true,
    revision: after.revision,
    name,
    normalized,
    next_runs_utc: nextRunsUtc(normalized, after.timezone, new Date(), 3),
    dependency: { availability: refreshed.availability, reason: refreshed.reason },
    restarted: false,
  };
}

/** 从目录当前配置构造一个标准化调度（用于未提交 schedule 的保存）。 */
function scheduleFromItem(item: TaskCatalogItem): NormalizedSchedule {
  const schedule = item.schedule;
  switch (schedule.kind) {
    case 'interval':
      return { kind: 'interval', interval_seconds: schedule.interval_seconds ?? 600 };
    case 'daily':
      return { kind: 'daily', hhmm: schedule.hhmm ?? '09:00' };
    case 'weekly':
      return { kind: 'weekly', weekday: schedule.weekday ?? 4, hhmm: schedule.hhmm ?? '16:00' };
    case 'monthly':
      return { kind: 'monthly', day_of_month: schedule.day_of_month ?? 1, hhmm: schedule.hhmm ?? '09:00' };
    default:
      return { kind: 'off' };
  }
}

/** 应用保存修订前的 revision。 */
function beforeRevision(db: SqliteDatabase, config: AppConfig): string {
  return currentRevision(db, config);
}

/** 把 enabled 写回任务所属分区的对应 enabled 字段。 */
function applyToggle(db: SqliteDatabase, item: TaskCatalogItem, enabled: boolean, changedBy: string): void {
  if (item.name === 'backup') {
    const stored = loadAppSettings(db)['monitoring'] ?? {};
    const payload = structuredClone(stored);
    const current = typeof payload['backup_schedule'] === 'string' ? payload['backup_schedule'] : 'off';
    const next = enabled ? (current === 'daily' || current === 'weekly' ? current : 'daily') : 'off';
    if (next !== current) {
      applyAtPath(payload, ['backup_schedule'], next);
      saveAppSettings(db, 'monitoring', payload);
      recordConfigHistory(db, { section: `tasks:${item.name}`, changedKeys: ['backup_schedule'], changedBy });
    }
    return;
  }
  const enabledField = item.parameters.find((p) => p.key === 'enabled');
  if (enabledField) {
    const stored = loadAppSettings(db)[enabledField.section] ?? {};
    const payload = structuredClone(stored);
    applyAtPath(payload, enabledField.path, enabled);
    saveAppSettings(db, enabledField.section, payload);
    recordConfigHistory(db, { section: `tasks:${item.name}`, changedKeys: ['enabled'], changedBy });
    return;
  }
  // 任务没有显式 enabled 参数 → 在所属分区写 known enabled 键。
  const fallback = toggleFieldFor(item);
  if (fallback) {
    const stored = loadAppSettings(db)[fallback.section] ?? {};
    const payload = structuredClone(stored);
    applyAtPath(payload, fallback.path, enabled);
    saveAppSettings(db, fallback.section, payload);
    recordConfigHistory(db, { section: `tasks:${item.name}`, changedKeys: ['enabled'], changedBy });
  }
}

/** 为无显式 enabled 参数的可启停任务找到其启用开关位置。 */
function toggleFieldFor(item: TaskCatalogItem): { section: string; path: string[] } | null {
  const map: Record<string, { section: string; path: string[] }> = {
    'disk-poll': { section: 'disk_health', path: ['enabled'] },
    'user-scan': { section: 'user_monitoring', path: ['enabled'] },
    'alert-escalate': { section: 'alerts', path: ['escalation_enabled'] },
    'capacity-alert': { section: 'alerts', path: ['capacity_alert_enabled'] },
    'daily-report': { section: 'report', path: ['daily_enabled'] },
    'weekly-report': { section: 'report', path: ['weekly', 'enabled'] },
    'monthly-report': { section: 'report', path: ['monthly', 'enabled'] },
  };
  return map[item.name] ?? null;
}

/**
 * 任务调度变更 → settings 权威字段或 `task_schedules` 覆盖落点。
 */
interface SchedulePath {
  section: string;
  kind: 'interval' | 'daily' | 'weekly' | 'monthly';
  path: string[];
  /** weekly 的星期字段路径。 */
  weekday_path?: string[];
  /** monthly 的日字段路径。 */
  day_path?: string[];
  /** off/切换类任务的额外处理。 */
  off_value?: string;
}

const SCHEDULE_PATHS: Record<string, SchedulePath> = {
  collect: { section: 'monitoring', kind: 'interval', path: ['poll_interval_seconds'] },
  'disk-poll': { section: 'monitoring', kind: 'interval', path: ['disk_poll_interval_seconds'] },
  'user-scan': { section: 'user_monitoring', kind: 'interval', path: ['scan_interval_seconds'] },
  inventory: { section: 'task_schedules', kind: 'interval', path: ['inventory', 'interval_seconds'] },
  'account-lifecycle': { section: 'task_schedules', kind: 'interval', path: ['account-lifecycle', 'interval_seconds'] },
  'alert-delivery-retry': { section: 'task_schedules', kind: 'interval', path: ['alert-delivery-retry', 'interval_seconds'] },
  'alert-escalate': { section: 'task_schedules', kind: 'interval', path: ['alert-escalate', 'interval_seconds'] },
  'capacity-alert': { section: 'task_schedules', kind: 'interval', path: ['capacity-alert', 'interval_seconds'] },
  'daily-report': { section: 'report', kind: 'daily', path: ['daily_time'] },
  'weekly-report': { section: 'report', kind: 'weekly', path: ['weekly', 'time'], weekday_path: ['weekly', 'weekday'] },
  'monthly-report': { section: 'report', kind: 'monthly', path: ['monthly', 'time'], day_path: ['monthly', 'day_of_month'] },
  prune: { section: 'task_schedules', kind: 'interval', path: ['prune', 'interval_seconds'] },
  'storage-sample': { section: 'task_schedules', kind: 'daily', path: ['storage-sample', 'hhmm'] },
};

/** 保存调度变更：把标准化结果写回权威字段或 `task_schedules` 覆盖。 */
function applySchedule(
  name: string,
  normalized: NormalizedSchedule,
): Array<{ section: string; path: string[]; value: unknown }> {
  if (name === 'backup') {
    const writes: Array<{ section: string; path: string[]; value: unknown }> = [];
    if (normalized.kind === 'off') {
      writes.push({ section: 'monitoring', path: ['backup_schedule'], value: 'off' });
      return writes;
    }
    if (normalized.kind === 'daily') {
      writes.push({ section: 'monitoring', path: ['backup_schedule'], value: 'daily' });
      if (normalized.hhmm) {
        writes.push({ section: 'task_schedules', path: ['backup', 'hhmm'], value: normalized.hhmm });
      }
      return writes;
    }
    if (normalized.kind === 'weekly') {
      writes.push({ section: 'monitoring', path: ['backup_schedule'], value: 'weekly' });
      if (normalized.hhmm) {
        writes.push({ section: 'task_schedules', path: ['backup', 'hhmm'], value: normalized.hhmm });
      }
      if (normalized.weekday !== undefined) {
        writes.push({ section: 'task_schedules', path: ['backup', 'weekday'], value: normalized.weekday });
      }
      return writes;
    }
    return writes;
  }
  const target = SCHEDULE_PATHS[name];
  if (!target) return [];
  const writes: Array<{ section: string; path: string[]; value: unknown }> = [];
  if (normalized.kind === 'off') {
    if (target.off_value !== undefined) {
      writes.push({ section: target.section, path: target.path, value: target.off_value });
    }
    return writes;
  }
  if (normalized.kind === 'interval' && target.kind === 'interval') {
    writes.push({ section: target.section, path: target.path, value: normalized.interval_seconds ?? 600 });
    return writes;
  }
  if (normalized.kind === 'daily' && target.kind === 'daily') {
    writes.push({ section: target.section, path: target.path, value: normalized.hhmm });
    return writes;
  }
  if (normalized.kind === 'weekly' && target.kind === 'weekly') {
    writes.push({ section: target.section, path: target.path, value: normalized.hhmm });
    if (target.weekday_path) {
      writes.push({ section: target.section, path: target.weekday_path, value: normalized.weekday });
    }
    return writes;
  }
  if (normalized.kind === 'monthly' && target.kind === 'monthly') {
    writes.push({ section: target.section, path: target.path, value: normalized.hhmm });
    if (target.day_path) {
      writes.push({ section: target.section, path: target.day_path, value: normalized.day_of_month });
    }
    return writes;
  }
  return writes;
}