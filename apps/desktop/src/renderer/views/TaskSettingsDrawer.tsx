/**
 * 任务设置抽屉（Task settings drawer）——从任务中心「设置」按钮打开。
 *
 * 展示所选任务的中文名、启停开关、调度编辑、专属参数与时区说明。
 * 保存走 `PUT /api/system/tasks/:name/config`（带 revision 乐观并发控制），
 * 冲突时保留草稿提示刷新。旧服务端没有 config 接口时自动回退。
 *
 * 设计要点：
 * - 所有内置定时任务均支持编辑调度（间隔 / 每天 / 每周 / 每月 / 备份每日或每周）。
 * - 时间/周期类参数统一用「数值 + 单位（秒/分钟/小时/天）」表达，输入过程不抢焦点。
 * - 与调度重复的参数（如「扫描周期」「星期」「时间」「备份频率」）不在参数区重复出现。
 */
import { useEffect, useState } from 'react';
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
  if (value % 86400 === 0 && value >= 86400) return `每 ${value / 86400} 天`;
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
    default: {
      const form: ScheduleForm = { kind: 'off' };
      if (schedule.hhmm) form.hhmm = schedule.hhmm;
      if (schedule.weekday !== undefined) form.weekday = schedule.weekday;
      return form;
    }
  }
}

/** 把表单值还原成 `PUT` 请求的调度载荷。 */
function schedulePayload(form: ScheduleForm, itemName: string, enabled: boolean): Record<string, unknown> {
  if (itemName === 'backup' && !enabled) {
    return { kind: 'off' };
  }
  switch (form.kind) {
    case 'interval': return { kind: 'interval', interval_seconds: form.interval_seconds ?? 600 };
    case 'daily': return { kind: 'daily', hhmm: form.hhmm ?? (itemName === 'backup' ? '02:00' : '09:00') };
    case 'weekly': return {
      kind: 'weekly',
      weekday: form.weekday ?? (itemName === 'backup' ? 6 : 4),
      hhmm: form.hhmm ?? (itemName === 'backup' ? '02:00' : '16:00'),
    };
    case 'monthly': return { kind: 'monthly', day_of_month: form.day_of_month ?? 1, hhmm: form.hhmm ?? '09:00' };
    default: return { kind: 'off' };
  }
}

/** 时长单位（基准秒）。 */
const DURATION_UNITS = [
  { label: '秒', factor: 1 },
  { label: '分钟', factor: 60 },
  { label: '小时', factor: 3600 },
  { label: '天', factor: 86400 },
] as const;

/** 为秒数挑选最直观的整数单位（天 > 小时 > 分钟 > 秒）。 */
export function pickDurationUnit(seconds: number): number {
  if (Number.isFinite(seconds) && seconds > 0) {
    if (seconds % 86400 === 0) return 86400;
    if (seconds % 3600 === 0) return 3600;
    if (seconds % 60 === 0) return 60;
  }
  return 1;
}

function formatNumberDisplay(value: number): string {
  if (!Number.isFinite(value)) return '';
  return String(Number(value.toFixed(2)));
}

/** 秒数友好输入：数值 + 单位（秒/分钟/小时/天），编辑过程中不打断输入。 */
function DurationInput({ seconds, min, disabled, onChange }: {
  seconds: number; min?: number; disabled?: boolean; onChange(next: number): void;
}): React.JSX.Element {
  const [factor, setFactor] = useState(() => pickDurationUnit(seconds));
  const [text, setText] = useState(() => formatNumberDisplay(seconds / pickDurationUnit(seconds)));

  useEffect(() => {
    const expected = Math.round(Number(text) * factor);
    if (text === '' || !Number.isFinite(expected) || expected !== seconds) {
      setText(formatNumberDisplay(seconds / factor));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seconds]);

  const minFloor = min ?? 0;

  function commitText(rawText: string, unitFactor: number, clampMin: boolean): void {
    const trimmed = rawText.trim();
    if (trimmed === '') return;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return;
    const rawSeconds = Math.round(parsed * unitFactor);
    const nextSeconds = clampMin ? Math.max(minFloor, rawSeconds) : rawSeconds;
    onChange(nextSeconds);
    if (clampMin && nextSeconds !== rawSeconds) {
      setText(formatNumberDisplay(nextSeconds / unitFactor));
    }
  }

  return (
    <span className="duration-input">
      <input
        type="number"
        min={minFloor === 0 ? 0 : Math.max(0, Number((minFloor / factor).toFixed(2)))}
        step="any"
        disabled={disabled}
        value={text}
        onChange={(event) => {
          const nextText = event.target.value;
          setText(nextText);
          commitText(nextText, factor, false);
        }}
        onBlur={() => {
          if (text.trim() === '') {
            const fallback = Math.max(minFloor, seconds);
            setText(formatNumberDisplay(fallback / factor));
            return;
          }
          commitText(text, factor, true);
        }}
      />
      <select
        disabled={disabled}
        value={String(factor)}
        aria-label="时间单位"
        onChange={(event) => {
          const nextFactor = Number(event.target.value);
          setFactor(nextFactor);
          const numeric = Number(text);
          if (Number.isFinite(numeric) && text.trim() !== '') {
            const nextSeconds = Math.max(minFloor, Math.round(numeric * nextFactor));
            onChange(nextSeconds);
            setText(formatNumberDisplay(nextSeconds / nextFactor));
          } else {
            setText(formatNumberDisplay(seconds / nextFactor));
          }
        }}
      >
        {DURATION_UNITS.map((unit) => <option key={unit.factor} value={unit.factor}>{unit.label}</option>)}
      </select>
    </span>
  );
}

/** 判断文本类字段是否需要跨列展示（如收件人列表、主题前缀）。 */
function isWideField(field: TaskField): boolean {
  if (field.type === 'multiselect') return true;
  if (field.type === 'text') {
    return /addr|assignee|prefix|email|list/i.test(field.key) || (field.hint?.includes('逗号') ?? false);
  }
  return false;
}

/** 单字段编辑控件（按类型渲染）。 */
function FieldControl({ field, value, onChange }: {
  field: TaskField; value: number | string | boolean | string[]; onChange(next: number | string | boolean | string[]): void;
}): React.JSX.Element {
  if (field.type === 'boolean') {
    return (
      <label className="task-field task-field-toggle task-field-toggle-card">
        <input type="checkbox" checked={value === true} onChange={(event) => onChange(event.target.checked)} />
        <span className="task-toggle-text">
          <strong>{field.label}</strong>
          {field.hint ? <small className="task-hint">{field.hint}</small> : null}
        </span>
      </label>
    );
  }
  if (field.type === 'select') {
    const current = String(value ?? field.default ?? '');
    return (
      <label className="task-field">
        <span className="task-field-label">{field.label}</span>
        <select value={current} onChange={(event) => onChange(event.target.value)}>
          {(field.options ?? []).map((option) => (
            <option key={option} value={option}>
              {option === 'off' ? '关闭' : option === 'daily' ? '每天' : option === 'weekly' ? '每周' : option}
            </option>
          ))}
        </select>
        {field.hint ? <small className="task-hint">{field.hint}</small> : null}
      </label>
    );
  }
  if (field.type === 'multiselect') {
    const selected = Array.isArray(value) ? value : [];
    return (
      <label className="task-field task-field-wide">
        <span className="task-field-label">{field.label}</span>
        <select multiple value={selected} onChange={(event) => onChange(Array.from(event.target.selectedOptions, (opt) => opt.value))}>
          {(field.options ?? []).map((option) => <option key={option} value={option}>{option}</option>)}
        </select>
        {field.hint ? <small className="task-hint">{field.hint}</small> : null}
      </label>
    );
  }
  if (field.type === 'number') {
    const isDuration = field.unit === '秒';
    if (isDuration) {
      return (
        <label className="task-field">
          <span className="task-field-label">{field.label}</span>
          <DurationInput seconds={Number(value ?? field.default ?? 0)} min={field.min} onChange={(next) => onChange(next)} />
          {field.hint ? <small className="task-hint">{field.hint}</small> : null}
        </label>
      );
    }
    return (
      <label className="task-field">
        <span className="task-field-label">{field.label}{field.unit ? `（${field.unit}）` : ''}</span>
        <input
          type="number"
          min={field.min} max={field.max} step={field.step}
          value={String(value ?? field.default ?? '')}
          onChange={(event) => {
            const raw = Number(event.target.value);
            if (Number.isFinite(raw)) onChange(raw);
          }}
        />
        {field.hint ? <small className="task-hint">{field.hint}</small> : null}
      </label>
    );
  }
  return (
    <label className={`task-field${isWideField(field) ? ' task-field-wide' : ''}`}>
      <span className="task-field-label">{field.label}</span>
      <input type="text" value={String(value ?? field.default ?? '')} onChange={(event) => onChange(event.target.value)} />
      {field.hint ? <small className="task-hint">{field.hint}</small> : null}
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

/** 调度编辑器已覆盖的参数键（避免与其重复显示）。 */
function scheduleBoundKeys(kind: ScheduleForm['kind'], itemName: string): Set<string> {
  const keys = new Set<string>();
  if (itemName === 'backup') {
    keys.add('backup_schedule');
    return keys;
  }
  if (kind === 'interval') keys.add('scan_interval_seconds');
  if (kind === 'weekly') { keys.add('weekday'); keys.add('time'); }
  if (kind === 'monthly') { keys.add('day_of_month'); keys.add('time'); }
  if (kind === 'daily') keys.add('time');
  return keys;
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
  const [noticeError, setNoticeError] = useState(false);

  const changeDraft = (key: string, value: number | string | boolean | string[]): void => {
    setDrafts((current) => ({ ...current, [key]: value }));
  };

  const isBackup = item.name === 'backup';
  const scheduleEditable = item.schedule_editable !== false;
  const hiddenKeys = scheduleEditable ? scheduleBoundKeys(schedule.kind, item.name) : new Set<string>();
  const visibleFields = item.parameters.filter((field) => !hiddenKeys.has(field.key));

  // 对 backup 任务，关闭状态时记住其日/周计划，启用时自动切换为每天/每周。
  const backupKind: 'daily' | 'weekly' = schedule.kind === 'weekly' ? 'weekly' : 'daily';

  function toggleEnabled(nextEnabled: boolean): void {
    setEnabled(nextEnabled);
    if (isBackup && nextEnabled && schedule.kind === 'off') {
      setSchedule({
        kind: 'daily',
        hhmm: schedule.hhmm ?? '02:00',
        weekday: schedule.weekday ?? 6,
      });
    }
  }

  async function save(): Promise<void> {
    setBusy(true);
    setNotice(null);
    setNoticeError(false);
    try {
      const parameters: Record<string, number | string | boolean> = {};
      for (const field of item.parameters) {
        if (hiddenKeys.has(field.key)) continue;
        const value = drafts[field.key];
        if (Array.isArray(value)) continue;
        if (value !== field.value) parameters[field.key] = value as number | string | boolean;
      }
      const effectiveSchedule: ScheduleForm = isBackup
        ? (enabled
          ? {
              kind: backupKind,
              hhmm: schedule.hhmm ?? '02:00',
              ...(backupKind === 'weekly' ? { weekday: schedule.weekday ?? 6 } : {}),
            }
          : { kind: 'off' })
        : schedule;
      const result = await sendJson<TaskConfigResult>('PUT', `/api/system/tasks/${encodeURIComponent(item.name)}/config`, {
        revision,
        enabled,
        schedule: schedulePayload(effectiveSchedule, item.name, enabled),
        parameters,
      });
      if (result.ok) {
        setNotice('已保存，将在下一次调度生效');
        onSave();
      } else {
        setNoticeError(true);
        setNotice('保存失败，请重试');
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setNoticeError(true);
      setNotice(/刷新|conflict|过期|409/i.test(message) ? `${message}（你的草稿已保留）` : message);
    } finally {
      setBusy(false);
    }
  }

  const badge = !item.enabled && item.toggleable
    ? { text: '已停用', tone: 'muted' as const }
    : availabilityBadge(item.availability, item.reason);

  return (
    <Card
      className="task-drawer"
      title={`设置 · ${item.label}`}
      hint={item.name}
      action={(
        <div className="task-drawer-head-actions">
          <Pill text={badge.text} tone={badge.tone} />
          <Pill text={scheduleLabel(item.schedule)} tone="muted" />
          <button type="button" className="btn-secondary" onClick={onClose}>关闭</button>
        </div>
      )}
    >
      <div className="task-drawer-body">
        {item.reason ? <div className="task-drawer-warning">{item.reason}</div> : null}

        {item.toggleable ? (
          <label className="task-enable-bar">
            <input type="checkbox" checked={enabled} onChange={(event) => toggleEnabled(event.target.checked)} />
            <span className="task-enable-copy">
              <strong>启用此任务</strong>
              <small>{enabled ? '任务已启用，将按下方调度自动运行' : '任务已停用，不再按计划自动运行'}</small>
            </span>
          </label>
        ) : null}

        <div className={`task-drawer-sections${visibleFields.length > 0 ? ' has-params' : ''}`}>
          <section className="task-section">
            <div className="task-section-head">
              <h4>调度计划</h4>
              <span className="task-section-sub">{timezone || '服务端时区'}</span>
            </div>
            {scheduleEditable ? (
              <div className="task-schedule-fields">
                {isBackup ? (
                  <>
                    <label className="task-field">
                      <span className="task-field-label">备份频率</span>
                      <select
                        disabled={!enabled}
                        value={backupKind}
                        onChange={(event) => {
                          const nextKind = event.target.value === 'weekly' ? 'weekly' : 'daily';
                          setSchedule({
                            kind: nextKind,
                            hhmm: schedule.hhmm ?? '02:00',
                            weekday: schedule.weekday ?? 6,
                          });
                        }}
                      >
                        <option value="daily">每天</option>
                        <option value="weekly">每周</option>
                      </select>
                    </label>
                    {backupKind === 'weekly' ? (
                      <label className="task-field">
                        <span className="task-field-label">星期</span>
                        <select
                          disabled={!enabled}
                          value={String(schedule.weekday ?? 6)}
                          onChange={(event) => setSchedule({ ...schedule, kind: 'weekly', weekday: Number(event.target.value) })}
                        >
                          {Array.from({ length: 7 }, (_, index) => (
                            <option key={index} value={String(index)}>{weekdayLabel(index)}</option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                    <label className="task-field">
                      <span className="task-field-label">执行时间</span>
                      <input
                        type="time"
                        disabled={!enabled}
                        value={schedule.hhmm ?? '02:00'}
                        onChange={(event) => setSchedule({
                          ...schedule,
                          kind: backupKind,
                          hhmm: event.target.value || '02:00',
                        })}
                      />
                    </label>
                    {!enabled ? <small className="task-hint">勾选上方「启用此任务」后可修改备份计划</small> : null}
                  </>
                ) : (
                  <>
                    {schedule.kind === 'interval' ? (
                      <label className="task-field">
                        <span className="task-field-label">{item.name === 'user-scan' ? '扫描间隔' : '运行间隔'}</span>
                        <DurationInput
                          seconds={schedule.interval_seconds ?? 600}
                          min={60}
                          onChange={(next) => setSchedule({ ...schedule, interval_seconds: next })}
                        />
                        <small className="task-hint">最小 1 分钟，按上次完成或周期自动触发</small>
                      </label>
                    ) : null}
                    {schedule.kind === 'weekly' ? (
                      <label className="task-field">
                        <span className="task-field-label">星期</span>
                        <select
                          value={String(schedule.weekday ?? 4)}
                          onChange={(event) => setSchedule({ ...schedule, weekday: Number(event.target.value) })}
                        >
                          {Array.from({ length: 7 }, (_, index) => (
                            <option key={index} value={String(index)}>{weekdayLabel(index)}</option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                    {schedule.kind === 'monthly' ? (
                      <label className="task-field">
                        <span className="task-field-label">每月日期</span>
                        <select
                          value={String(schedule.day_of_month ?? 1)}
                          onChange={(event) => setSchedule({ ...schedule, day_of_month: Number(event.target.value) })}
                        >
                          {Array.from({ length: 28 }, (_, index) => (
                            <option key={index + 1} value={String(index + 1)}>每月 {index + 1} 日</option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                    {(schedule.kind === 'daily' || schedule.kind === 'weekly' || schedule.kind === 'monthly') ? (
                      <label className="task-field">
                        <span className="task-field-label">执行时间</span>
                        <input
                          type="time"
                          value={schedule.hhmm ?? '09:00'}
                          onChange={(event) => setSchedule({ ...schedule, hhmm: event.target.value || '09:00' })}
                        />
                      </label>
                    ) : null}
                  </>
                )}
              </div>
            ) : (
              <div className="task-readonly">固定调度：{scheduleLabel(item.schedule)}（不可修改）</div>
            )}
          </section>

          {visibleFields.length > 0 ? (
            <section className="task-section">
              <div className="task-section-head">
                <h4>任务参数</h4>
                <span className="task-section-sub">{visibleFields.length} 项</span>
              </div>
              <div className="task-field-grid">
                {visibleFields.map((field) => (
                  <FieldControl
                    key={field.key}
                    field={field}
                    value={drafts[field.key]}
                    onChange={(next) => changeDraft(field.key, next)}
                  />
                ))}
              </div>
            </section>
          ) : null}
        </div>
      </div>

      <div className="task-drawer-footer">
        <div className="task-drawer-footer-actions">
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void save()}>
            {busy ? '保存中…' : '保存'}
          </button>
          <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>取消</button>
          {notice ? (
            <small role="status" className={noticeError ? 'task-status-error' : 'task-status-ok'}>
              {notice}
            </small>
          ) : null}
        </div>
        <small className="task-drawer-note">调度按 {timezone || '服务端时区'} 计算 · 保存后在下一次调度评估生效</small>
      </div>
    </Card>
  );
}

/** 把一个 UTC 时间戳列表格式化成可见的「下次运行」行。 */
export function nextRunLines(utc: number[] | undefined, timezone: string): string[] {
  if (!utc || utc.length === 0) return ['无后续调度'];
  return utc.map((value) => `${formatClock(value)}（${timezone || '服务端时区'}）`);
}
