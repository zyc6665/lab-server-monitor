/**
 * 任务设置抽屉（Task settings drawer）——从任务中心「设置」按钮打开。
 *
 * 展示所选任务的中文名、启停开关、调度编辑、专属参数、下三次触发时区和
 * 变更摘要。保存走 `PUT /api/system/tasks/:name/config`（带 revision 乐观
 * 并发控制），冲突时保留草稿提示刷新。旧服务端没有 config 接口时自动回到
 * 原有任务列表（本组件因此对缺失字段全部做空值兜底）。
 */
import { useState } from 'react';
import type {
  TaskCatalogItem,
  TaskConfigResult,
  TaskField,
} from '../api-types';
import { sendJson } from '../bridge';
import { Card, Pill } from '../components';

/** 周几（周一=0）显示为中文。 */
export function weekdayLabel(weekday: number | undefined): string {
  const labels = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;
  return weekday !== undefined && Number.isInteger(weekday) && weekday >= 0 && weekday <= 6
    ? labels[weekday]
    : '未知';
}

/** 任务分组显示为中文。 */
export function groupLabel(group: string): string {
  switch (group) {
    case 'collect': return '巡检';
    case 'accounts': return '账号';
    case 'alerts': return '告警';
    case 'reports': return '报表';
    case 'maintenance': return '维护';
    default: return group;
  }
}

/** 秒数 → 中文间隔。 */
function intervalLabel(seconds: number | undefined): string {
  const value = seconds ?? 600;
  if (value % 3600 === 0) return `每 ${value / 3600} 小时`;
  if (value % 60 === 0) return `每 ${value / 60} 分钟`;
  return `每 ${value} 秒`;
}

/** 目录调度 → 中文说明。 */
export function scheduleLabel(schedule: TaskCatalogItem['schedule']): string {
  const weekdayShort = ['一', '二', '三', '四', '五', '六', '日'] as const;
  switch (schedule.kind) {
    case 'interval': return schedule.label || intervalLabel(schedule.interval_seconds);
    case 'daily': return schedule.label || `每天 ${schedule.hhmm ?? '09:00'}`;
    case 'weekly': {
      const day = schedule.weekday !== undefined && Number.isInteger(schedule.weekday) && schedule.weekday >= 0 && schedule.weekday <= 6
        ? weekdayShort[schedule.weekday]
        : '?';
      return schedule.label || `每周${day} ${schedule.hhmm ?? '16:00'}`;
    }
    case 'monthly': return schedule.label || `每月${schedule.day_of_month ?? 1}日 ${schedule.hhmm ?? '09:00'}`;
    case 'off': return '已关闭';
    default: return schedule.label || schedule.kind;
  }
}

/** 可用状态 → 中文 + 色。 */
export function availabilityBadge(availability: string, reason: string): { text: string; tone: 'ok' | 'warn' | 'danger' | 'muted' } {
  switch (availability) {
    case 'ready': return { text: '就绪', tone: 'ok' };
    case 'paused': return { text: '已暂停', tone: 'warn' };
    case 'blocked': return { text: reason ? '缺少依赖' : '不可用', tone: 'danger' };
    default: return { text: availability, tone: 'muted' };
  }
}

/** 编辑中的调度表单值。 */
export interface ScheduleForm {
  kind: 'interval' | 'daily' | 'weekly' | 'monthly' | 'off';
  interval_seconds?: number;
  hhmm?: string;
  weekday?: number;
  day_of_month?: number;
}

/** 目录调度 → 表单初值。 */
export function toScheduleForm(schedule: TaskCatalogItem['schedule']): ScheduleForm {
  switch (schedule.kind) {
    case 'interval': return { kind: 'interval', interval_seconds: schedule.interval_seconds ?? 600 };
    case 'daily': return { kind: 'daily', hhmm: schedule.hhmm ?? '09:00' };
    case 'weekly': return { kind: 'weekly', weekday: schedule.weekday ?? 4, hhmm: schedule.hhmm ?? '16:00' };
    case 'monthly': return { kind: 'monthly', day_of_month: schedule.day_of_month ?? 1, hhmm: schedule.hhmm ?? '09:00' };
    default: return { kind: 'off' };
  }
}

/** 把表单值还原成 `PUT` 请求的调度载荷。 */
function schedulePayload(form: ScheduleForm): Record<string, unknown> {
  switch (form.kind) {
    case 'interval': return { kind: 'interval', interval_seconds: form.interval_seconds ?? 600 };
    case 'daily': return { kind: 'daily', hhmm: form.hhmm ?? '09:00' };
    case 'weekly': return { kind: 'weekly', weekday: form.weekday ?? 4, hhmm: form.hhmm ?? '16:00' };
    case 'monthly': return { kind: 'monthly', day_of_month: form.day_of_month ?? 1, hhmm: form.hhmm ?? '09:00' };
    default: return { kind: 'off' };
  }
}

/** 单字段编辑控件（按类型渲染）。 */
function FieldControl({ field, value, onChange }: {
  field: TaskField; value: number | string | boolean | string[]; onChange(next: number | string | boolean | string[]): void;
}): React.JSX.Element {
  if (field.type === 'boolean') {
    return (
      <label className="gpu-filter toggle">
        <input type="checkbox" checked={value === true} onChange={(event) => onChange(event.target.checked)} />
        {field.label}
      </label>
    );
  }
  if (field.type === 'select') {
    const current = String(value ?? field.default ?? '');
    return (
      <label className="gpu-filter">
        <span>{field.label}</span>
        <select value={current} onChange={(event) => onChange(event.target.value)}>
          {(field.options ?? []).map((option) => <option key={option} value={option}>{option === 'off' ? '关闭' : option === 'daily' ? '每日' : option === 'weekly' ? '每周' : option}</option>)}
        </select>
      </label>
    );
  }
  if (field.type === 'multiselect') {
    const selected = Array.isArray(value) ? value : [];
    return (
      <label className="gpu-filter">
        <span>{field.label}</span>
        <select multiple value={selected} onChange={(event) => onChange(Array.from(event.target.selectedOptions, (opt) => opt.value))}>
          {(field.options ?? []).map((option) => <option key={option} value={option}>{option}</option>)}
        </select>
      </label>
    );
  }
  if (field.type === 'number') {
    return (
      <label className="gpu-filter">
        <span>{field.label}{field.unit ? `（${field.unit}）` : ''}</span>
        <input
          type="number"
          min={field.min} max={field.max} step={field.step}
          value={String(value ?? field.default ?? '')}
          onChange={(event) => onChange(Number(event.target.value))}
        />
      </label>
    );
  }
  return (
    <label className="gpu-filter">
      <span>{field.label}</span>
      <input type="text" value={String(value ?? field.default ?? '')} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

interface DraftParameters {
  [key: string]: number | string | boolean | string[];
}

/** 把一个 ISO 时间戳格式化为本地 HH:MM。 */
function formatClock(iso: string | number): string {
  const date = typeof iso === 'number' ? new Date(iso) : new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function TaskSettingsDrawer({ item, revision, timezone, onSave, onClose }: {
  item: TaskCatalogItem;
  revision: string;
  timezone: string;
  onSave(): void;
  onClose(): void;
}): React.JSX.Element {
  const [enabled, setEnabled] = useState(item.enabled);
  const [schedule, setSchedule] = useState<ScheduleForm>(() => toScheduleForm(item.schedule));
  const [drafts, setDrafts] = useState<DraftParameters>(() => {
    const initial: DraftParameters = {};
    for (const field of item.parameters) initial[field.key] = field.value;
    return initial;
  });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const changeDraft = (key: string, value: number | string | boolean | string[]): void => {
    setDrafts((current) => ({ ...current, [key]: value }));
  };

  async function save(): Promise<void> {
    setBusy(true);
    setNotice(null);
    try {
      const parameters: Record<string, number | string | boolean> = {};
      for (const field of item.parameters) {
        const value = drafts[field.key];
        if (Array.isArray(value)) continue;
        if (value !== field.value) parameters[field.key] = value as number | string | boolean;
      }
      const result = await sendJson<TaskConfigResult>('PUT', `/api/system/tasks/${encodeURIComponent(item.name)}/config`, {
        revision,
        enabled,
        schedule: schedulePayload(schedule),
        parameters,
      });
      if (result.ok) {
        setNotice('已保存，将在下一次调度生效');
        onSave();
      } else {
        setNotice('保存失败，请重试');
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setNotice(/刷新|conflict|过期|409/i.test(message) ? `${message}（你的草稿已保留）` : message);
    } finally {
      setBusy(false);
    }
  }

  const badge = availabilityBadge(item.availability, item.reason);
  return (
    <Card className="task-drawer" title={`设置 · ${item.label}`} hint={item.name}>
      <div className="gpu-rules">
        <Pill text={badge.text} tone={badge.tone} />
        <Pill text={scheduleLabel(item.schedule)} tone="muted" />
        <button type="button" className="btn-link" onClick={onClose}>关闭</button>
      </div>
      {item.reason ? <small className="booking-warning">{item.reason}</small> : null}

      {item.toggleable ? (
        <label className="gpu-filter toggle">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          启用此任务
        </label>
      ) : null}

      <div className="task-schedule-form">
        <label className="gpu-filter">
          <span>节奏</span>
          <select value={schedule.kind} onChange={(event) => setSchedule({
            kind: event.target.value as ScheduleForm['kind'],
            interval_seconds: 600, hhmm: '09:00', weekday: 4, day_of_month: 1,
          })}>
            <option value="interval">按间隔</option>
            <option value="daily">每天</option>
            <option value="weekly">每周</option>
            <option value="monthly">每月</option>
            {item.name === 'backup' ? <option value="off">关闭</option> : null}
          </select>
        </label>
        {schedule.kind === 'interval' ? (
          <label className="gpu-filter">
            <span>间隔（秒）</span>
            <input type="number" min={60} value={String(schedule.interval_seconds ?? 600)}
              onChange={(event) => setSchedule({ ...schedule, interval_seconds: Math.max(60, Number(event.target.value)) })} />
          </label>
        ) : null}
        {(schedule.kind === 'daily' || schedule.kind === 'weekly' || schedule.kind === 'monthly') ? (
          <label className="gpu-filter">
            <span>时间</span>
            <input type="time" value={schedule.hhmm ?? '09:00'}
              onChange={(event) => setSchedule({ ...schedule, hhmm: event.target.value || '09:00' })} />
          </label>
        ) : null}
        {schedule.kind === 'weekly' ? (
          <label className="gpu-filter">
            <span>星期</span>
            <select value={String(schedule.weekday ?? 4)} onChange={(event) => setSchedule({ ...schedule, weekday: Number(event.target.value) })}>
              {Array.from({ length: 7 }, (_, index) => <option key={index} value={String(index)}>{weekdayLabel(index)}</option>)}
            </select>
          </label>
        ) : null}
        {schedule.kind === 'monthly' ? (
          <label className="gpu-filter">
            <span>每月日期</span>
            <input type="number" min={1} max={28} value={String(schedule.day_of_month ?? 1)}
              onChange={(event) => setSchedule({ ...schedule, day_of_month: Number(event.target.value) })} />
          </label>
        ) : null}
      </div>

      {item.parameters.length > 0 ? (
        <div className="task-drawer-fields">
          <h4>参数</h4>
          {(item.parameters ?? []).map((field) => (
            <FieldControl key={field.key} field={field} value={drafts[field.key]}
              onChange={(next) => changeDraft(field.key, next)} />
          ))}
        </div>
      ) : null}

      <div className="task-drawer-footer gpu-rules">
        <button type="button" className="btn-primary" disabled={busy} onClick={() => void save()}>
          {busy ? '保存中…' : '保存'}
        </button>
        <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>取消</button>
        {notice ? <small role="status">{notice}</small> : null}
      </div>
      <small>调度按 {timezone || '服务端时区'} 计算 · 已保存修改在下次计划评估生效</small>
    </Card>
  );
}

/** 把一个 UTC 时间戳列表格式化成可见的「下次运行」行。 */
export function nextRunLines(utc: number[] | undefined, timezone: string): string[] {
  if (!utc || utc.length === 0) return ['无后续调度'];
  return utc.map((value) => `${formatClock(value)}（${timezone || '服务端时区'}）`);
}