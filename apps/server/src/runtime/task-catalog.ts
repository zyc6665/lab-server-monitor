/**
 * 任务目录（task catalog）——任务中心的「单一事实源」。
 *
 * 描述 14 个内置定时任务：名称、中文标签、分组、当前节奏、启停意愿、依赖
 * 可用性，以及每个任务允许编辑的专属参数。参数指向既有 settings 分区的权威
 * 字段（monitoring / alerts / report / user_monitoring / disk_health），目录只
 * 描述，不存储；保存时由 `config/task-settings.ts` 映射回原分区。
 *
 * 兼容原则：任务英文 ID、现有运行记录、手动运行接口和旧客户端字段保持不变。
 * 未启用（被配置关闭）的任务也会出现在目录里，availability 标为 paused。
 */
import type { AppConfig } from '../config/config';
import { SETTINGS_SCHEMA, type FieldSpec } from '../config/schema';
import { loadEffectiveSettings, type Settings } from '../config/service';
import { loadAppSettings } from '../storage/settings';
import { getSecret } from '../storage/secrets';
import { SECRET_SMTP_PASSWORD, SECRET_WEBHOOK_URL } from '../config/secrets';
import { createHash } from 'node:crypto';

type SqliteDatabase = import('better-sqlite3').Database;

/** 任务在界面与当前时区的分组。 */
export type TaskGroup = 'collect' | 'accounts' | 'alerts' | 'reports' | 'maintenance';

/** 任务可用状态。 */
export type TaskAvailability = 'ready' | 'paused' | 'blocked';

/** 参数字段类型。 */
export type TaskFieldType = 'number' | 'text' | 'boolean' | 'select' | 'multiselect';

/** 字典中的可编辑参数字段。 */
export interface TaskField {
  /** 参数键（任务唯一）。 */
  key: string;
  /** 中文标签。 */
  label: string;
  type: TaskFieldType;
  /** 单位（如「分钟」「小时」「条」「天」）。 */
  unit?: string;
  /** 数值范围 / 步进。 */
  min?: number;
  max?: number;
  step?: number;
  /** select 的候选值。 */
  options?: string[];
  /** 当前有效值（多选为数组）。 */
  value: number | string | boolean | string[];
  /** 默认值（恢复默认用）。 */
  default: number | string | boolean | string[];
  /** 该字段落到的 settings 分区。 */
  section: string;
  /** 分区内的取值路径（可嵌套，如 ['account_policy','notice_days']）。 */
  path: string[];
  /** UI 提示。 */
  hint?: string;
}

/** 调度配置（普通化），目录返回值之一。 */
export interface TaskScheduleSpec {
  /** 节奏类型。 */
  kind: 'interval' | 'daily' | 'weekly' | 'monthly' | 'off';
  /** 间隔秒数（interval 时）。 */
  interval_seconds?: number;
  /** 每日/每周/每月的触发时间 "HH:MM"。 */
  hhmm?: string;
  /** 周几（weekly，周一=0）。 */
  weekday?: number;
  /** 每月几号（monthly，1-28）。 */
  day_of_month?: number;
  /** 显示文本（如「每 10 分钟」「每天 09:00」「每周五 16:00」）。 */
  label: string;
}

/** 目录中一项任务。 */
export interface TaskCatalogItem {
  /** 任务英文 ID。 */
  name: string;
  /** 中文标签。 */
  label: string;
  /** 分组。 */
  group: TaskGroup;
  /** 是否按配置启用。 */
  enabled: boolean;
  /** 可用状态：ready / paused（管理员关闭）/ blocked（缺少依赖）。 */
  availability: TaskAvailability;
  /** 不可用或暂停的原因（空串表示 ready）。 */
  reason: string;
  /** 当前调度。 */
  schedule: TaskScheduleSpec;
  /** 可编辑参数。 */
  parameters: TaskField[];
  /** 是否支持启停开关。 */
  toggleable: boolean;
  /** 是否支持「立即运行」。 */
  runnable: boolean;
  /** 是否允许编辑调度（否则为固定节奏，只能查看）。 */
  schedule_editable?: boolean;
}

/** `GET /api/system/tasks/config` 的响应。 */
export interface TaskCatalogResponse {
  revision: string;
  timezone: string;
  items: TaskCatalogItem[];
}

/** 读取嵌套路径（如 ['account_policy','notice_days']）。 */
function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 从权威 SETTINGS_SCHEMA 读取数字字段的 default/min/max，避免目录与校验漂移。 */
function schemaFieldSpec(section: string, path: string[]): FieldSpec | undefined {
  const sec = SETTINGS_SCHEMA[section];
  if (!sec) return undefined;
  let fields: Record<string, FieldSpec> | undefined = sec.fields;
  for (let i = 0; i < path.length; i += 1) {
    const spec: FieldSpec | undefined = fields?.[path[i]];
    if (!spec) return undefined;
    if (i === path.length - 1) return spec;
    fields = spec.fields;
  }
  return undefined;
}

function schemaNum(
  key: string,
  label: string,
  sectionObj: Record<string, unknown>,
  section: string,
  path: string[],
  fallback: { default: number; min?: number; max?: number },
  extra: Omit<TaskField, 'key' | 'label' | 'type' | 'value' | 'default' | 'section' | 'path' | 'min' | 'max'> = {},
): TaskField {
  const spec = schemaFieldSpec(section, path);
  const def = asNumber(spec?.default) ?? fallback.default;
  const min = spec?.min ?? fallback.min;
  const max = spec?.max ?? fallback.max;
  const raw = path.reduce<unknown>((cur, seg) => (cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[seg] : undefined), sectionObj);
  const value = asNumber(raw) ?? def;
  return num(key, label, value, def, {
    section,
    path,
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...extra,
  });
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

/** 主机名列表（用于主机范围字段的候选）。 */
function hostNames(config: AppConfig): string[] {
  return (config.servers ?? []).map((server) => server.name);
}

/** 判断 SMTP 是否就绪（host + 密码都有）。 */
function smtpReady(db: SqliteDatabase, settings: Settings): boolean {
  const smtp = settings.smtp as Record<string, unknown> | undefined;
  const host = typeof smtp?.host === 'string' ? smtp.host.trim() : '';
  return host !== '' && getSecret(db, SECRET_SMTP_PASSWORD) !== null;
}

function webhookReady(db: SqliteDatabase): boolean {
  return getSecret(db, SECRET_WEBHOOK_URL) !== null;
}

/** 一周中的中文名（周一=0，与 schedule-time 一致）。 */
const WEEKDAY_LABELS = ['一', '二', '三', '四', '五', '六', '日'] as const;

/** 读取 `task_schedules` 中某任务的调度覆盖对象。 */
function taskScheduleOverride(rawSettings: Record<string, Record<string, unknown>>, name: string): Record<string, unknown> {
  const all = rawSettings['task_schedules'];
  if (!all || typeof all !== 'object' || Array.isArray(all)) return {};
  const entry = (all as Record<string, unknown>)[name];
  return entry && typeof entry === 'object' && !Array.isArray(entry)
    ? (entry as Record<string, unknown>)
    : {};
}

/** 秒数 → 中文节奏。 */
function intervalLabel(seconds: number | undefined): string {
  const value = seconds ?? 600;
  if (value % 86400 === 0 && value >= 86400) return `每 ${value / 86400} 天`;
  if (value % 3600 === 0) return `每 ${value / 3600} 小时`;
  if (value % 60 === 0) return `每 ${value / 60} 分钟`;
  return `每 ${value} 秒`;
}

/**
 * 构建完整任务目录。
 *
 * @param config 服务器配置（决定主机范围、候选项）。
 */
export function buildTaskCatalog(db: SqliteDatabase, config: AppConfig): TaskCatalogResponse {
  const settings = loadEffectiveSettings(db);
  const rawSettings = loadAppSettings(db);
  const monitoring = settings.monitoring as Record<string, unknown>;
  const alerts = settings.alerts as Record<string, unknown>;
  const report = settings.report as Record<string, unknown>;
  const userMonitoring = settings.user_monitoring as Record<string, unknown>;
  const diskHealth = settings.disk_health as Record<string, unknown>;
  const tz = asString(monitoring['timezone'], 'UTC');
  const hosts = hostNames(config);
  const scheduleInterval = (taskName: string, fallback: number): number => {
    const val = asNumber(taskScheduleOverride(rawSettings, taskName)['interval_seconds']);
    return val !== undefined && val >= 60 ? Math.round(val) : fallback;
  };
  const scheduleHhmm = (taskName: string, fallback: string): string =>
    asString(taskScheduleOverride(rawSettings, taskName)['hhmm'], fallback);
  const scheduleWeekday = (taskName: string, fallback: number): number => {
    const val = asNumber(taskScheduleOverride(rawSettings, taskName)['weekday']);
    return val !== undefined && Number.isInteger(val) && val >= 0 && val <= 6 ? val : fallback;
  };

  const items: TaskCatalogItem[] = [];

  // -- 常规巡检 --------------------------------------------------------------
  items.push({
    name: 'collect',
    label: '常规巡检',
    group: 'collect',
    enabled: true,
    availability: 'ready',
    reason: '',
    schedule: {
      kind: 'interval',
      interval_seconds: asNumber(monitoring['poll_interval_seconds']) ?? 600,
      label: intervalLabel(asNumber(monitoring['poll_interval_seconds'])),
    },
    toggleable: false,
    runnable: true,
    parameters: [
      schemaNum('concurrency', '并发数', monitoring, 'monitoring', ['concurrency'], { default: 8, min: 1, max: 32 }, { unit: '个', hint: '同时采集的主机数' }),
      schemaNum('stage_retries', '阶段重试', monitoring, 'monitoring', ['stage_retries'], { default: 1, min: 0, max: 3 }, { unit: '次' }),
    ],
  });

  // -- 磁盘巡检 --------------------------------------------------------------
  items.push({
    name: 'disk-poll',
    label: '磁盘巡检',
    group: 'collect',
    enabled: asBool(diskHealth['enabled'], true),
    availability: 'ready',
    reason: '',
    schedule: {
      kind: 'interval',
      interval_seconds: asNumber(monitoring['disk_poll_interval_seconds']) ?? 86400,
      label: intervalLabel(asNumber(monitoring['disk_poll_interval_seconds'])),
    },
    toggleable: true,
    runnable: true,
    parameters: [
      bool('use_sudo', '需要 sudo', asBool(diskHealth['use_sudo'], true), true, { section: 'disk_health', path: ['use_sudo'] }),
      schemaNum('disk_health_retention_days', '数据保留', monitoring, 'monitoring', ['disk_health_retention_days'], { default: 7, min: 1, max: 365 }, { unit: '天' }),
    ],
  });

  // -- 账号扫描 --------------------------------------------------------------
  items.push({
    name: 'user-scan',
    label: '账号扫描',
    group: 'accounts',
    enabled: asBool(userMonitoring['enabled'], true),
    availability: hosts.length === 0 ? 'blocked' : 'ready',
    reason: hosts.length === 0 ? '没有配置服务器主机' : '',
    schedule: {
      kind: 'interval',
      interval_seconds: asNumber(userMonitoring['scan_interval_seconds']) ?? 3600,
      label: intervalLabel(asNumber(userMonitoring['scan_interval_seconds'])),
    },
    toggleable: true,
    runnable: true,
    parameters: [
      schemaNum('scan_interval_seconds', '扫描周期', userMonitoring, 'user_monitoring', ['scan_interval_seconds'], { default: 3600, min: 300, max: 86400 }, { unit: '秒' }),
      schemaNum('usage_interval_seconds', '占用统计周期', userMonitoring, 'user_monitoring', ['usage_interval_seconds'], { default: 259200, min: 3600, max: 604800 }, { unit: '秒' }),
      schemaNum('usage_timeout_seconds', '占用超时', userMonitoring, 'user_monitoring', ['usage_timeout_seconds'], { default: 0, min: 0, max: 604800 }, { unit: '秒', hint: '0 表示不限' }),
      schemaNum('command_timeout', '命令超时', userMonitoring, 'user_monitoring', ['command_timeout'], { default: 120, min: 10, max: 600 }, { unit: '秒' }),
    ],
  });

  // -- 资产盘点 --------------------------------------------------------------
  const inventoryInterval = scheduleInterval('inventory', 21600);
  items.push({
    name: 'inventory',
    label: '资产盘点',
    group: 'collect',
    enabled: hosts.length > 0,
    availability: hosts.length === 0 ? 'blocked' : 'ready',
    reason: hosts.length === 0 ? '没有配置服务器主机' : '',
    schedule: { kind: 'interval', interval_seconds: inventoryInterval, label: intervalLabel(inventoryInterval) },
    toggleable: false,
    runnable: true,
    parameters: [
      num('inventory_timeout', '单机超时', asNumber(monitoring['inventory_timeout']) ?? 30, 30, { section: 'monitoring', path: ['inventory_timeout'], min: 10, unit: '秒' }),
    ],
  });

  // -- 账号生命周期 ----------------------------------------------------------
  const lifecycleInterval = scheduleInterval('account-lifecycle', 3600);
  items.push({
    name: 'account-lifecycle',
    label: '账号生命周期',
    group: 'accounts',
    enabled: true,
    availability: 'ready',
    reason: '',
    schedule: { kind: 'interval', interval_seconds: lifecycleInterval, label: intervalLabel(lifecycleInterval) },
    toggleable: false,
    runnable: true,
    parameters: [
      schemaNum('notice_days', '到期提醒提前', userMonitoring, 'user_monitoring', ['account_policy', 'notice_days'], { default: 7, min: 0, max: 90 }, { unit: '天' }),
    ],
  });

  // -- 告警重试 --------------------------------------------------------------
  const retryInterval = scheduleInterval('alert-delivery-retry', 60);
  items.push({
    name: 'alert-delivery-retry',
    label: '通知重试',
    group: 'alerts',
    enabled: asBool(alerts['enabled'], true),
    availability: 'ready',
    reason: '',
    schedule: { kind: 'interval', interval_seconds: retryInterval, label: intervalLabel(retryInterval) },
    toggleable: false,
    runnable: true,
    parameters: [
      num('retry_batch_size', '每批数量', asNumber(alerts['retry_batch_size']) ?? 50, 50, { section: 'alerts', path: ['retry_batch_size'], min: 1, max: 500, unit: '条' }),
    ],
  });

  // -- 告警升级 --------------------------------------------------------------
  const escalateInterval = scheduleInterval('alert-escalate', 60);
  items.push({
    name: 'alert-escalate',
    label: '告警升级',
    group: 'alerts',
    enabled: asBool(alerts['escalation_enabled'], true),
    availability: 'ready',
    reason: '',
    schedule: { kind: 'interval', interval_seconds: escalateInterval, label: intervalLabel(escalateInterval) },
    toggleable: true,
    runnable: true,
    parameters: [
      schemaNum('escalation_warning_minutes', '警告等待', alerts, 'alerts', ['escalation_warning_minutes'], { default: 60, min: 1, max: 10080 }, { unit: '分钟' }),
      schemaNum('escalation_critical_minutes', '严重等待', alerts, 'alerts', ['escalation_critical_minutes'], { default: 15, min: 1, max: 1440 }, { unit: '分钟' }),
      txt('escalation_assignee', '升级接收人', asString(alerts['escalation_assignee'], ''), '', { section: 'alerts', path: ['escalation_assignee'], hint: '二次升级抄送的邮箱，多个用逗号分隔' }),
    ],
  });

  // -- 容量预警 --------------------------------------------------------------
  const capacityInterval = scheduleInterval('capacity-alert', 21600);
  items.push({
    name: 'capacity-alert',
    label: '容量预警',
    group: 'alerts',
    enabled: asBool(alerts['capacity_alert_enabled'], true),
    availability: webhookReady(db) || smtpReady(db, settings) ? 'ready' : 'blocked',
    reason: webhookReady(db) || smtpReady(db, settings) ? '' : '未配置告警通知（SMTP 或 Webhook）',
    schedule: { kind: 'interval', interval_seconds: capacityInterval, label: intervalLabel(capacityInterval) },
    toggleable: true,
    runnable: true,
    parameters: [
      schemaNum('capacity_alert_days', '提前预警', alerts, 'alerts', ['capacity_alert_days'], { default: 7, min: 1, max: 90 }, { unit: '天' }),
    ],
  });

  // -- 日报 ---------------------------------------------------------------
  const executive = (report['executive'] ?? {}) as Record<string, unknown>;
  const dailyRecipients = asString(report['to_addrs'] as unknown as string, '') || '';
  items.push({
    name: 'daily-report',
    label: '日报',
    group: 'reports',
    enabled: asBool(report['daily_enabled'], true),
    availability: smtpReady(db, settings) ? 'ready' : 'blocked',
    reason: smtpReady(db, settings) ? '' : '未配置 SMTP 发信',
    schedule: { kind: 'daily', hhmm: asString(report['daily_time'] as unknown as string, '09:00'), label: `每天 ${asString(report['daily_time'] as unknown as string, '09:00')}` },
    toggleable: true,
    runnable: true,
    parameters: [
      txt('subject_prefix', '主题前缀', asString(report['subject_prefix'] as unknown as string, '[Server Daily Report]'), '[Server Daily Report]', { section: 'report', path: ['subject_prefix'] }),
      bool('executive_enabled', '管理层摘要', asBool(executive['enabled'], false), false, { section: 'report', path: ['executive', 'enabled'] }),
      txt('executive_to_addrs', '管理层收件人', asString(executive['to_addrs'] as unknown as string, ''), '', { section: 'report', path: ['executive', 'to_addrs'], hint: '多个用逗号分隔，留空使用主收件人' }),
      txt('to_addrs', '收件人', dailyRecipients, '', { section: 'report', path: ['to_addrs'], hint: '多个用逗号分隔' }),
    ],
  });

  // -- 周报 ---------------------------------------------------------------
  const weekly = (report['weekly'] ?? {}) as Record<string, unknown>;
  const weeklyWeekday = asNumber(weekly['weekday']) ?? 4;
  const weeklyTime = asString(weekly['time'] as unknown as string, '16:00');
  items.push({
    name: 'weekly-report',
    label: '周报',
    group: 'reports',
    enabled: asBool(weekly['enabled'], true),
    availability: smtpReady(db, settings) ? 'ready' : 'blocked',
    reason: smtpReady(db, settings) ? '' : '未配置 SMTP 发信',
    schedule: {
      kind: 'weekly',
      weekday: weeklyWeekday,
      hhmm: weeklyTime,
      label: `每周${WEEKDAY_LABELS[weeklyWeekday] ?? '五'} ${weeklyTime}`,
    },
    toggleable: true,
    runnable: true,
    parameters: [
      sel('weekday', '星期', weeklyWeekday, 4, { section: 'report', path: ['weekly', 'weekday'], type: 'select', options: WEEKDAY_LABELS.map((_, index) => String(index)), hint: '周一=0 … 周日=6' }),
      txt('time', '时间', weeklyTime, '16:00', { section: 'report', path: ['weekly', 'time'], hint: 'HH:MM' }),
      txt('subject_prefix', '主题前缀', asString(weekly['subject_prefix'] as unknown as string, '[Server Weekly Report]'), '[Server Weekly Report]', { section: 'report', path: ['weekly', 'subject_prefix'] }),
      txt('to_addrs', '收件人', asString(weekly['to_addrs'] as unknown as string, dailyRecipients), dailyRecipients, { section: 'report', path: ['weekly', 'to_addrs'], hint: '多个用逗号分隔' }),
    ],
  });

  // -- 月报 ---------------------------------------------------------------
  const monthly = (report['monthly'] ?? {}) as Record<string, unknown>;
  const monthlyDay = asNumber(monthly['day_of_month']) ?? 1;
  const monthlyTime = asString(monthly['time'] as unknown as string, '09:00');
  items.push({
    name: 'monthly-report',
    label: '月报',
    group: 'reports',
    enabled: asBool(monthly['enabled'], false),
    availability: smtpReady(db, settings) ? 'ready' : 'blocked',
    reason: smtpReady(db, settings) ? '' : '未配置 SMTP 发信',
    schedule: { kind: 'monthly', day_of_month: monthlyDay, hhmm: monthlyTime, label: `每月${monthlyDay}日 ${monthlyTime}` },
    toggleable: true,
    runnable: true,
    parameters: [
      num('day_of_month', '每月日期', monthlyDay, 1, { section: 'report', path: ['monthly', 'day_of_month'], min: 1, max: 28, unit: '日' }),
      txt('time', '时间', monthlyTime, '09:00', { section: 'report', path: ['monthly', 'time'], hint: 'HH:MM' }),
      txt('subject_prefix', '主题前缀', asString(monthly['subject_prefix'] as unknown as string, '[Server Monthly Report]'), '[Server Monthly Report]', { section: 'report', path: ['monthly', 'subject_prefix'] }),
      txt('to_addrs', '收件人', asString(monthly['to_addrs'] as unknown as string, dailyRecipients), dailyRecipients, { section: 'report', path: ['monthly', 'to_addrs'], hint: '多个用逗号分隔' }),
    ],
  });

  // -- 数据清理 ---------------------------------------------------------------
  const pruneInterval = scheduleInterval('prune', 3600);
  items.push({
    name: 'prune',
    label: '数据清理',
    group: 'maintenance',
    enabled: true,
    availability: 'ready',
    reason: '',
    schedule: { kind: 'interval', interval_seconds: pruneInterval, label: intervalLabel(pruneInterval) },
    toggleable: false,
    runnable: true,
    parameters: [
      schemaNum('retention_days', '数据保留', monitoring, 'monitoring', ['retention_days'], { default: 90, min: 1, max: 730 }, { unit: '天' }),
      schemaNum('host_metrics_max_points', '每主机点数', monitoring, 'monitoring', ['host_metrics_max_points'], { default: 100, min: 10, max: 10000 }, { unit: '点' }),
      schemaNum('alert_history_retention_days', '告警历史保留', monitoring, 'monitoring', ['alert_history_retention_days'], { default: 30, min: 1, max: 3650 }, { unit: '天' }),
    ],
  });

  // -- 存储采样 ---------------------------------------------------------------
  const storageSampleTime = scheduleHhmm('storage-sample', '00:00');
  items.push({
    name: 'storage-sample',
    label: '存储采样',
    group: 'maintenance',
    enabled: true,
    availability: 'ready',
    reason: '',
    schedule: { kind: 'daily', hhmm: storageSampleTime, label: `每天 ${storageSampleTime}` },
    toggleable: false,
    runnable: true,
    parameters: [
      num('storage_sample_retention_days', '趋势保留', asNumber(monitoring['storage_sample_retention_days']) ?? 180, 180, { section: 'monitoring', path: ['storage_sample_retention_days'], min: 30, max: 730, unit: '天' }),
    ],
  });

  // -- 数据库备份 ---------------------------------------------------------------
  const backupSchedule = asString(monitoring['backup_schedule'] as unknown as string, 'off');
  const backupTime = scheduleHhmm('backup', '02:00');
  const backupWeekday = scheduleWeekday('backup', 6);
  items.push({
    name: 'backup',
    label: '数据库备份',
    group: 'maintenance',
    enabled: backupSchedule === 'daily' || backupSchedule === 'weekly',
    availability: 'ready',
    reason: '',
    schedule: backupSchedule === 'daily'
      ? { kind: 'daily', hhmm: backupTime, label: `每天 ${backupTime}` }
      : backupSchedule === 'weekly'
        ? { kind: 'weekly', hhmm: backupTime, weekday: backupWeekday, label: `每周${WEEKDAY_LABELS[backupWeekday] ?? '日'} ${backupTime}` }
        : { kind: 'off', hhmm: backupTime, weekday: backupWeekday, label: '已关闭' },
    toggleable: true,
    runnable: true,
    parameters: [
      sel('backup_schedule', '频率', backupSchedule, 'off', { section: 'monitoring', path: ['backup_schedule'], type: 'select', options: ['off', 'daily', 'weekly'], hint: '关闭、每日或每周（须配合执行时间）' }),
      schemaNum('backup_keep', '保留份数', monitoring, 'monitoring', ['backup_keep'], { default: 7, min: 1, max: 60 }, { unit: '份' }),
    ],
  });

  // 所有内置任务均支持编辑调度（既有字段或 task_schedules 覆盖）。
  for (const item of items) item.schedule_editable = true;

  // 稳定 revision：全部任务名 + 每个参数当前值 + 调度值 + 启停意愿的摘要。
  const digestSource = JSON.stringify(items.map(item => ({
    n: item.name, e: item.enabled, s: item.schedule, p: item.parameters.map(p => [p.key, p.value]),
  })));
  let revision = 'v0';
  try {
    revision = createHash('sha1').update(digestSource).digest('hex').slice(0, 12);
  } catch {
    revision = `v0.${items.length}`;
  }

  return { revision, timezone: tz, items };
}

/** 快捷构造：数字字段。 */
function num(key: string, label: string, value: number, def: number, extra: Omit<TaskField, 'key' | 'label' | 'type' | 'value' | 'default'>): TaskField {
  return { key, label, type: 'number' as const, value, default: def, ...extra };
}

/** 快捷构造：文本字段。 */
function txt(key: string, label: string, value: string, def: string, extra: Omit<TaskField, 'key' | 'label' | 'type' | 'value' | 'default'>): TaskField {
  return { key, label, type: 'text' as const, value, default: def, ...extra };
}

/** 快捷构造：布尔字段。 */
function bool(key: string, label: string, value: boolean, def: boolean, extra: Omit<TaskField, 'key' | 'label' | 'type' | 'value' | 'default'>): TaskField {
  return { key, label, type: 'boolean' as const, value, default: def, ...extra };
}

/** 快捷构造：选择字段（单选 select 或 multiselect）。extra 可带 type 选 multiselect。 */
function sel(
  key: string,
  label: string,
  value: number | string | string[],
  def: number | string | string[],
  extra: Omit<TaskField, 'key' | 'label' | 'value' | 'default'> & { type?: 'select' | 'multiselect' },
): TaskField {
  const { type = 'select', ...rest } = extra;
  return { key, label, type, value, default: def, ...rest };
}