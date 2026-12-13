import { describe, expect, it } from 'vitest';

import {
  allowsExtras,
  confirmMatches,
  defaultOperationFor,
  hostWritable,
  jobLabel,
  needsPassword,
  operationHint,
  planStepSkipped,
  USER_OPERATION_LABELS,
  USER_OPERATIONS,
} from '../src/renderer/users-admin';
import type { UserHostRow, UserPlan } from '../src/renderer/api-types';

const host = (extra: Partial<UserHostRow> = {}): UserHostRow => ({ name: 'h1', ...extra });

const plan = (over: Partial<UserPlan> = {}): UserPlan => ({
  operation: 'create',
  host: 'h1',
  account: 'zhangsan',
  plan_hash: 'abc',
  steps: [],
  ...over,
});

describe('account operations', () => {
  it('offers the six operations the server supports', () => {
    expect(USER_OPERATIONS).toEqual(['create', 'reset', 'docker', 'data', 'disable', 'enable']);
    expect(USER_OPERATION_LABELS.create).toBe('新建账号');
    expect(USER_OPERATION_LABELS.disable).toBe('停用账号');
    expect(operationHint('create')).toContain('家目录');
    expect(operationHint('unknown')).toBe('');
  });

  it('only asks for a password on create and reset', () => {
    expect(needsPassword('create')).toBe(true);
    expect(needsPassword('reset')).toBe(true);
    expect(needsPassword('disable')).toBe(false);
    expect(needsPassword('data')).toBe(false);
  });

  it('only shows the docker/data extras when creating', () => {
    expect(allowsExtras('create')).toBe(true);
    expect(allowsExtras('enable')).toBe(false);
  });

  it('requires the global switch, the host switch and a sudo password', () => {
    expect(hostWritable(host({ allow_user_write: true, sudo_ok: true }), true)).toBe(true);
    expect(hostWritable(host({ allow_user_write: true, sudo_configured: true }), true)).toBe(true);
    expect(hostWritable(host({ allow_user_write: true, sudo_ok: true }), false)).toBe(false);
    expect(hostWritable(host({ allow_user_write: false, sudo_ok: true }), true)).toBe(false);
    expect(hostWritable(host({ allow_user_write: true }), true)).toBe(false);
    expect(hostWritable(null, true)).toBe(false);
  });

  it('confirms when the typed name matches the plan account', () => {
    expect(confirmMatches(plan(), 'zhangsan')).toBe(true);
    expect(confirmMatches(plan(), '  zhangsan  ')).toBe(true);
    expect(confirmMatches(plan(), 'zhangsa')).toBe(false);
    expect(confirmMatches(plan(), '')).toBe(false);
    expect(confirmMatches(null, 'zhangsan')).toBe(false);
  });

  it('labels jobs and skipped steps for the result panel', () => {
    expect(jobLabel('running')).toBe('执行中');
    expect(jobLabel('done')).toBe('已完成');
    expect(jobLabel('error')).toBe('执行失败');
    expect(planStepSkipped({ id: 's1', title: 't', command: 'c', skipped_reason: '没有 docker 组' })).toBe(true);
    expect(planStepSkipped({ id: 's1', title: 't', command: 'c' })).toBe(false);
  });

  it('defaults to reset for present accounts and create otherwise', () => {
    expect(defaultOperationFor({ state: 'present' })).toBe('reset');
    expect(defaultOperationFor({ state: 'missing' })).toBe('create');
  });
});
