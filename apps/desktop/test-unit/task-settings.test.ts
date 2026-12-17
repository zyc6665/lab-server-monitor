import { describe, expect, it } from 'vitest';
import {
  availabilityBadge,
  groupLabel,
  pickDurationUnit,
  scheduleLabel,
  toScheduleForm,
  weekdayLabel,
  type ScheduleForm,
} from '../src/renderer/views/TaskSettingsDrawer';

describe('task settings helpers', () => {
  it('labels weekdays with Monday = 0', () => {
    expect(weekdayLabel(4)).toBe('周五');
    expect(weekdayLabel(0)).toBe('周一');
    expect(weekdayLabel(6)).toBe('周日');
    expect(weekdayLabel(99)).toBe('未知');
  });

  it('labels task groups in Chinese', () => {
    expect(groupLabel('collect')).toBe('巡检');
    expect(groupLabel('accounts')).toBe('账号');
    expect(groupLabel('alerts')).toBe('告警');
    expect(groupLabel('reports')).toBe('报表');
    expect(groupLabel('maintenance')).toBe('维护');
    // @ts-expect-error unknown group falls back to the raw value.
    expect(groupLabel('other')).toBe('other');
  });

  it('describes each schedule kind', () => {
    expect(scheduleLabel({ kind: 'interval', interval_seconds: 600, label: '' })).toBe('每 10 分钟');
    expect(scheduleLabel({ kind: 'interval', interval_seconds: 3600, label: '' })).toBe('每 1 小时');
    expect(scheduleLabel({ kind: 'interval', interval_seconds: 86400, label: '' })).toBe('每 1 天');
    expect(scheduleLabel({ kind: 'daily', hhmm: '09:00', label: '' })).toBe('每天 09:00');
    expect(scheduleLabel({ kind: 'weekly', weekday: 4, hhmm: '16:00', label: '' })).toBe('每周五 16:00');
    expect(scheduleLabel({ kind: 'monthly', day_of_month: 1, hhmm: '09:00', label: '' })).toBe('每月1日 09:00');
    expect(scheduleLabel({ kind: 'off', label: '' })).toBe('已关闭');
  });

  it('builds an editable schedule form from a catalog schedule', () => {
    const fromWeekly = toScheduleForm({ kind: 'weekly', weekday: 4, hhmm: '16:00', label: '' });
    expect(fromWeekly).toEqual({ kind: 'weekly', weekday: 4, hhmm: '16:00' });
    const fromInterval = toScheduleForm({ kind: 'interval', interval_seconds: 300, label: '' });
    expect(fromInterval).toEqual({ kind: 'interval', interval_seconds: 300 });
    const fromOff = toScheduleForm({ kind: 'off', label: '' });
    expect(fromOff).toEqual({ kind: 'off' });
    const fromOffWithDefaults = toScheduleForm({ kind: 'off', hhmm: '02:00', weekday: 6, label: '已关闭' });
    expect(fromOffWithDefaults).toEqual({ kind: 'off', hhmm: '02:00', weekday: 6 });
  });

  it('maps availability to UI text and tone', () => {
    expect(availabilityBadge('ready', '')).toEqual({ text: '就绪', tone: 'ok' });
    expect(availabilityBadge('paused', '管理员暂停')).toEqual({ text: '已暂停', tone: 'warn' });
    expect(availabilityBadge('blocked', '缺少 SMTP')).toEqual({ text: '缺少依赖', tone: 'danger' });
  });
});

describe('ScheduleForm — editable draft shape', () => {
  it('is an interval form with a valid interval', () => {
    const form: ScheduleForm = { kind: 'interval', interval_seconds: 900 };
    expect(form.kind).toBe('interval');
    expect(form.interval_seconds).toBe(900);
  });

  it('picks the most natural duration unit', () => {
    expect(pickDurationUnit(3600)).toBe(3600); // 1 小时
    expect(pickDurationUnit(900)).toBe(60); // 15 分钟
    expect(pickDurationUnit(259200)).toBe(86400); // 3 天
    expect(pickDurationUnit(30)).toBe(1); // 秒
    expect(pickDurationUnit(0)).toBe(1);
  });
});