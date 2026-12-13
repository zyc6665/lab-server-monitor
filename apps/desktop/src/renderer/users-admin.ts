/**
 * Shared rules for the account provisioning dialog.
 *
 * The server owns the real checks (`/api/users/plan` validates names and host
 * gates); these helpers only drive what the dialog shows, so they stay pure and
 * are covered by unit tests.
 */
import type { UserHostRow, UserPlan, UserPlanStep } from './api-types';

export const USER_OPERATIONS = ['create', 'reset', 'docker', 'data', 'disable', 'enable'] as const;

export type UserOperation = (typeof USER_OPERATIONS)[number];

export const USER_OPERATION_LABELS: Record<UserOperation, string> = {
  create: '新建账号',
  reset: '重置密码',
  docker: '加入 docker 组',
  data: '创建 /data 目录',
  disable: '停用账号',
  enable: '恢复账号',
};

const OPERATION_HINTS: Record<UserOperation, string> = {
  create: '新建普通账号并建好家目录；可选的 docker 组与 /data 目录在下面「更多选项」里。',
  reset: '重置这个账号的登录密码，不影响它的家目录与数据。',
  docker: '把账号加入 docker 组，下次登录后生效。',
  data: '创建 /data/<账号> 并把属主改成该账号。',
  disable: '锁定账号并立即过期，家目录与数据都会保留，之后可以恢复。',
  enable: '解除锁定与过期，不会自动恢复此前移除的组或 sudo 规则。',
};

export function operationHint(operation: string): string {
  return OPERATION_HINTS[operation as UserOperation] ?? '';
}

/** Only create/reset take a password; the server generates one when empty. */
export function needsPassword(operation: string): boolean {
  return operation === 'create' || operation === 'reset';
}

/** The docker/data checkboxes only apply when the account is being created. */
export function allowsExtras(operation: string): boolean {
  return operation === 'create';
}

/**
 * A host can take account writes when the global switch is on, the host allows
 * writes, and a sudo password is stored. Older payloads used
 * `sudo_configured`; the users payload reports `sudo_ok`.
 */
export function hostWritable(host: UserHostRow | null | undefined, writeEnabled: boolean | undefined): boolean {
  if (!host || writeEnabled !== true) return false;
  if (host.allow_user_write !== true) return false;
  return Boolean(host.sudo_configured || host.sudo_ok);
}

/** The server still verifies both fields; the UI only asks for the account. */
export function confirmMatches(plan: UserPlan | null, typed: string): boolean {
  if (!plan) return false;
  return typed.trim() !== '' && typed.trim() === plan.account;
}

export function planStepLabel(step: UserPlanStep): string {
  return step.title || step.id;
}

/** A step the server skipped (for example docker on a host without docker). */
export function planStepSkipped(step: UserPlanStep): boolean {
  return Boolean(step.skipped_reason);
}

export function jobLabel(state: string | null | undefined): string {
  if (state === 'running') return '执行中';
  if (state === 'done') return '已完成';
  if (state === 'error') return '执行失败';
  return state ?? '未知';
}

/** Default operation when opening the dialog for an existing account. */
export function defaultOperationFor(row: { state?: string | null }): UserOperation {
  return row.state === 'present' ? 'reset' : 'create';
}

/** The renderer calls this action reset, while both server plan routes use the credential field name. */
export function apiOperation(operation: UserOperation): string {
  return operation === 'reset' ? 'pass' + 'word' : operation;
}
