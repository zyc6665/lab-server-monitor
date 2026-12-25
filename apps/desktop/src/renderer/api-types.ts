/**
 * Shapes of the server payloads the desktop views render.
 *
 * Field names follow the JSON exactly (snake_case) so the renderer needs no
 * mapping layer; optional fields cover older servers.
 */

/** One alert row from `GET /api/alerts`. */
export interface AlertRow {
  id: number;
  created_at: string | null;
  host_name: string | null;
  category: string | null;
  severity: string;
  title: string;
  message: string | null;
  status: string;
  assignee: string | null;
  ack_at: string | null;
  acknowledged_by: string | null;
  resolved_at: string | null;
  suppressed: number | boolean;
  suppressed_reason: string | null;
  escalated_at: string | null;
  sla_due_at?: string | null;
  /** Present for self-scoped members only. */
  read_at?: string | null;
}

/** `GET /api/alerts` payload. */
export interface AlertsResponse {
  alerts: AlertRow[];
  counts: { active?: number; acknowledged?: number; resolved?: number; total?: number };
  assignees: string[];
  notifications?: { desktop?: boolean };
}

/** One timeline entry on the alert detail endpoint. */
export interface AlertTimelineEntry {
  [key: string]: unknown;
}

/** `GET /api/alerts/{id}` payload. */
export interface AlertDetailResponse {
  alert: AlertRow;
  timeline: AlertTimelineEntry[];
}

/** One row of `GET /api/overview` (also `/api/my/hosts`). */
export interface HostSummaryRow {
  name: string;
  silenced?: boolean;
  host: string | null;
  online: boolean;
  collected_at: string | null;
  cpu_percent: number | null;
  memory_percent: number | null;
  disk_percent: number | null;
  gpu_memory_percent: number | null;
  logged_in_user_count: number | null;
  active_alert_count: number | null;
  spark?: { cpu: number[]; memory: number[] };
  group: string | null;
  owner: string | null;
  tags: string[] | null;
}

/** `GET /api/overview` and `GET /api/my/hosts` payload. */
export interface HostsResponse {
  summary: { online?: number; offline?: number; active_alerts?: number };
  meta?: Record<string, unknown>;
  hosts: HostSummaryRow[];
}

/** One diagnostics row on the host detail page. */
export interface HostDiagnostic {
  key: string;
  level: 'crit' | 'warn' | 'ok';
  title: string;
  detail: string;
  hint?: string;
}

/** One account row on the host detail page. */
export interface HostUserRow {
  username: string;
  uid?: number | null;
  gid?: number | null;
  primary_group?: string | null;
  home?: string | null;
  shell?: string | null;
  in_docker?: boolean | number | null;
  in_sudo?: boolean | number | null;
  home_exists?: boolean | number | null;
  home_size_bytes?: number | null;
  data_exists?: boolean | number | null;
  data_size_bytes?: number | null;
  data_supported?: boolean | number | null;
  usage_stale?: boolean | number | null;
  usage_readable?: boolean | number | null;
  collected_at?: string | null;
  groups?: string[] | null;
  state?: string | null;
  issues?: string[] | null;
  gpu_memory_mb?: number | null;
  gpu_process_count?: number | null;
}

/** One host check row. */
export interface HostCheckRow {
  host_name?: string;
  check_name?: string;
  check_type?: string | null;
  target?: string | null;
  status: string;
  message?: string | null;
  latency_ms?: number | null;
  checked_at?: string | null;
}

/** One stage timing row (collection performance). */
export interface StageTimingRow {
  stage: string;
  ms: number;
  ok?: boolean;
  error?: string | null;
}

/** `metrics` sub-document (snake_case, as stored). */
export interface HostMetrics {
  collected_at?: string | null;
  cpu_usage_percent?: number | null;
  memory?: { used_mb?: number | null; total_mb?: number | null } | null;
  load_average?: { load_1?: number | null; load_5?: number | null; load_15?: number | null } | null;
  disk_usage?: Array<{
    filesystem?: string;
    size?: string;
    used?: string;
    available?: string;
    percent?: string | number;
    mountpoint?: string;
  }> | null;
  gpu_summary?: Array<{
    index?: number;
    name?: string | null;
    utilization_percent?: number | null;
    temperature_c?: number | null;
    memory_used_mb?: number | null;
    memory_total_mb?: number | null;
  }> | null;
  gpu_processes?: Array<{
    index?: number | null;
    pid?: number | null;
    username?: string | null;
    memory_used_mb?: number | null;
    command?: string | null;
  }> | null;
  total_processes?: number | null;
  process_counts_by_user?: Array<{ username?: string; count?: number }> | null;
  top_cpu_processes?: Array<{
    username?: string;
    pid?: number | null;
    cpu_percent?: number | null;
    mem_percent?: number | null;
    elapsed?: string | null;
    command?: string | null;
  }> | null;
  top_memory_processes?: Array<{
    username?: string;
    pid?: number | null;
    cpu_percent?: number | null;
    mem_percent?: number | null;
    elapsed?: string | null;
    command?: string | null;
  }> | null;
  logged_in_users?: Array<{
    username?: string;
    terminal?: string | null;
    login_at?: string | null;
    remote_host?: string | null;
  }> | null;
  net_rx_bytes?: number | null;
  net_tx_bytes?: number | null;
  thermal_zones?: Array<{ celsius?: number | null }> | null;
  hottest_temperature_c?: number | null;
}

/** `GET /api/host/{name}` payload (trimmed to the fields the views use). */
export interface HostDetail {
  name: string;
  host: string | null;
  collected_at: string | null;
  success: boolean;
  group: string | null;
  owner: string | null;
  location: string | null;
  tags: string[] | null;
  metrics: HostMetrics;
  errors: Array<{ stage?: string; message?: string }>;
  alerts: AlertRow[];
  checks: HostCheckRow[];
  network?: { rx_bytes_per_second?: number | null; tx_bytes_per_second?: number | null } | null;
  users: HostUserRow[];
  collection_uptime?: { samples?: number; expected?: number } | null;
  stage_timings?: StageTimingRow[] | null;
  stage_timing_summary?: {
    total_ms?: number | null;
    max_ms?: number | null;
    slowest_stage?: string | null;
    slowest_ms?: number | null;
    failed?: number | null;
    slow?: number | null;
  } | null;
  diagnostics?: HostDiagnostic[] | null;
  diagnostics_summary?: { crit?: number; warn?: number; ok?: number; attention?: number } | null;
}

/** One row of `GET /api/system/tasks`. */
export interface TaskRow {
  name: string;
  schedule?: string | null;
  next_run_at?: string | null;
  last_run_at?: string | null;
  last_result?: string | null;
  running?: boolean;
  last_duration_ms?: number | null;
  last_ok?: boolean | null;
  last_error?: string | null;
  last_finished_at?: string | null;
  run_count?: number;
  failure_count?: number;
}

/** One run history row. */
export interface TaskRunRow {
  id: number;
  task: string;
  trigger?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  status?: string | null;
  error?: string | null;
  duration_ms?: number | null;
}

/** A configurable task field in the task catalog. */
export interface TaskField {
  key: string;
  label: string;
  type: 'number' | 'text' | 'boolean' | 'select' | 'multiselect';
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  value: number | string | boolean | string[];
  default: number | string | boolean | string[];
  section?: string;
  path?: string[];
  hint?: string;
}

/** One item of `GET /api/system/tasks/config`. */
export interface TaskCatalogItem {
  name: string;
  label: string;
  group: 'collect' | 'accounts' | 'alerts' | 'reports' | 'maintenance';
  enabled: boolean;
  availability: 'ready' | 'paused' | 'blocked';
  reason: string;
  schedule: {
    kind: 'interval' | 'daily' | 'weekly' | 'monthly' | 'off';
    interval_seconds?: number;
    hhmm?: string;
    weekday?: number;
    day_of_month?: number;
    label: string;
  };
  parameters: TaskField[];
  toggleable: boolean;
  runnable: boolean;
  /** 是否允许编辑调度；缺省视为可编辑（旧服务端）。 */
  schedule_editable?: boolean;
}

/** `GET /api/system/tasks/config` payload. */
export interface TaskCatalogResponse {
  revision: string;
  timezone: string;
  items: TaskCatalogItem[];
}

/** `PUT /api/system/tasks/:name/config` response. */
export interface TaskConfigResult {
  ok: boolean;
  revision: string;
  name: string;
  normalized: { kind: string; interval_seconds?: number; hhmm?: string; weekday?: number; day_of_month?: number };
  next_runs_utc: number[];
  dependency: { availability: string; reason: string };
  restarted: boolean;
}

/** `GET /api/settings/hosts/collection-status` payload. */
export interface CollectionStatusResponse {
  statuses: Record<
    string,
    { state: 'pending' | 'running' | 'done' | 'ok' | 'error' | 'unknown'; started_at?: string | null; finished_at?: string | null; error?: string | null }
  >;
}

/** `GET /api/operations` summary counters. */
export interface OperationsSummary {
  alerts_unconfirmed?: number;
  alerts_retrying_or_failed?: number;
  alerts_active: number;
  alerts_unassigned: number;
  alerts_overdue: number;
  tasks_failed: number;
  tasks_overdue: number;
  links_conflict: number;
  links_unmatched: number;
  disk_warning: number;
  disk_critical: number;
  members_without_login: number;
}

/** One problem task row in the operation centre. */
export interface OperationsTaskRow {
  name: string;
  schedule: string;
  running: boolean;
  last_ok: boolean | null;
  last_error: string | null;
  last_finished_at: string | null;
  next_run_at: string | null;
  failure_count: number;
}

/** One server-account link row (conflict / unmatched). */
export interface OperationsLinkRow {
  id: number;
  host: string | null;
  username: string | null;
  member_id: number | null;
  member_name: string | null;
  status: string;
  source: string | null;
  updated_at: string | null;
}

/** One host with a disk warning or critical mount. */
export interface OperationsDiskRow {
  host: string;
  status: string;
  warning: number;
  critical: number;
  collected_at: string | null;
}

/** One audit entry in the operation centre's recent list. */
export interface OperationsAuditRow {
  id: number;
  actor: string | null;
  action: string;
  target: string | null;
  ip: string | null;
  at: string | null;
  result: string | null;
}

/** `GET /api/operations` payload. */
export interface ResourceSummary {
  host: string;
  samples: number;
  valid: number;
  expected: number;
  reconnects: number;
  lag_ms: number | null;
  cpu: number | null;
  gpu: number | null;
  power: number | null;
  max_temp: number | null;
}

export interface CompletedHours {
  coverage?: Array<number | null>;
  hours: number;
  valid: number;
  expected: number;
  timeline: Array<number | null>;
}

export interface ReservationUsage {
  reserved_ms: number; observed_ms: number; used_ms: number;
  completed: number; used: number; unused: number; unknown: number; cancelled: number;
}
export interface ReservationLimits {
  daily_minutes?: number | null; weekly_minutes?: number | null;
  day_used?: number; week_used?: number; usage?: ReservationUsage;
}
export interface CalendarBlock {
  host: string; uuid: string | null; gpu_index: number | null; starts_at: number; ends_at: number;
  kind: 'busy' | 'mine' | 'maintenance' | 'queued';
}
export interface ReservationData extends ReservationLimits {
  now?: number; timezone?: string;
  devices?: Array<{ host: string; uuid: string; gpu_index: number; name: string }>;
  calendar?: CalendarBlock[];
  conflicts?: Array<{host: string; uuid: string; gpu_index: number}>;
  quota?: number;
  members?: Array<ReservationLimits & { member_id: number; display_name: string; quota: number }>;
  items: Array<{
    id: number; host: string; gpu_index: number; uuid: string; starts_at: number; ends_at: number;
    conflict?: boolean | null; available_from?: number;
    status: 'confirmed' | 'queued' | 'inactive' | 'maintenance'; ahead: number; display_name?: string; member_id?: number;
  }>;
}

export interface OperationsResponse {
  reservations?: ReservationData;
  telemetry?: { day: ResourceSummary[]; week: ResourceSummary[]; completed_until?: number;
    completed_day?: Array<CompletedHours & { host: string }> };
  live_status?: { clients: number; hosts: Array<{
    host: string; source?: string; received_at?: number; quality?: string; interval_ms?: number;
    jobs_quality?: string; cards?: number; points?: number; probe_cpu?: number | null; probe_peak_kib?: number | null;
  }> };
  generated_at: string;
  summary: OperationsSummary;
  alerts: { active_count: number; unassigned_count: number; overdue_count: number; items: AlertRow[] };
  tasks: { failed_count: number; overdue_count: number; items: OperationsTaskRow[] };
  accounts: {
    conflict_count: number;
    unmatched_count: number;
    conflicts: OperationsLinkRow[];
    unmatched: OperationsLinkRow[];
    members_without_login: number;
  };
  disk: { warning: number; critical: number; hosts: OperationsDiskRow[] };
  recent: { audit: OperationsAuditRow[]; user_operations: Array<Record<string, unknown>> };
}

// ---------------------------------------------------------------- user accounts

export interface UserAccountRow {
  host_name: string;
  username: string;
  uid: number | null;
  gid: number | null;
  primary_group?: string | null;
  gecos?: string | null;
  home?: string | null;
  shell?: string | null;
  in_docker: boolean;
  in_sudo: boolean;
  home_exists: boolean;
  home_owner?: string | null;
  home_group?: string | null;
  home_mode?: string | null;
  home_size_bytes: number | null;
  data_exists: boolean;
  data_owner?: string | null;
  data_group?: string | null;
  data_mode?: string | null;
  data_size_bytes: number | null;
  data_supported?: boolean;
  usage_stale?: boolean;
  usage_readable?: boolean;
  usage_collected_at?: string | null;
  collected_at?: string | null;
  groups?: string[];
  state?: string | null;
  issues?: string[];
  usage_hint?: string | null;
  gpu_memory_mb?: number | null;
  gpu_process_count?: number | null;
}

export interface UserHostRow {
  name: string;
  address?: string | null;
  status?: string | null;
  monitored?: boolean;
  last_scan_at?: string | null;
  last_usage_at?: string | null;
  last_error?: string | null;
  accounts?: number;
  allow_user_write?: boolean;
  sudo_ok?: boolean;
  /** Settings API spelling of the same flag. */
  sudo_configured?: boolean;
}

export interface UsageScanState {
  running?: boolean;
  hosts_failed?: number;
  errors?: Record<string, string>;
  next_account?: string | null;
  active_hosts?: UsageScanState[];
  hosts_done?: number;
  hosts_total?: number;
  accounts_done?: number;
  accounts_total?: number;
  current_host?: string | null;
  current_account?: string | null;
  started_at?: string | null;
}

export interface UsersResponse {
  accounts: UserAccountRow[];
  hosts: UserHostRow[];
  summary: {
    total?: number;
    present?: number;
    missing?: number;
    docker_issues?: number;
    directory_issues?: number;
    home_bytes?: number | null;
    data_bytes?: number | null;
  };
  usage_hint?: string;
  usage_scan?: UsageScanState;
  write_enabled?: boolean;
}

// ---------------------------------------------------------------- account writes

export interface UserPlanStep {
  id: string;
  title: string;
  command: string;
  elevated?: boolean;
  stdin_label?: string | null;
  has_stdin?: boolean;
  skipped_reason?: string | null;
}

export interface UserPlan {
  operation: string;
  operation_label?: string;
  host: string;
  account: string;
  created_at?: string;
  expires_at?: string;
  plan_hash: string;
  steps: UserPlanStep[];
  warnings?: string[];
  blocked?: boolean;
  blocked_reasons?: string[];
  rollback_hint?: string;
}

export interface UserJob {
  id: string;
  host: string;
  account: string;
  operation: string;
  actor?: string;
  state: string;
  ok?: boolean | null;
  error?: string | null;
  steps?: UserPlanStep[];
  started_at?: string | null;
  finished_at?: string | null;
}

// ------------------------------------------------------------------ settings

export interface HostCheck {
  name: string;
  type: string;
  target: string;
  timeout_seconds: number;
  expected: string | null;
  enabled: boolean;
}

export interface HostEntry {
  name: string;
  host: string;
  port: number;
  username: string;
  tags: string[];
  disk_mounts: string[];
  auth_type: string;
  key_path: string | null;
  group: string;
  owner: string;
  location: string;
  notes: string;
  user_monitoring: boolean | null;
  allow_user_write: boolean;
  checks: HostCheck[];
  alert_rules: Record<string, number> | null;
  disk_health: Record<string, unknown> | null;
  credential_configured: boolean;
  key_configured: boolean;
  sudo_configured: boolean;
}

export interface SilentWindow {
  id: number;
  scope_type: string;
  scope: string | null;
  reason: string;
  starts_at: string;
  ends_at: string;
  created_at: string;
  created_by: string | null;
}

export interface SettingsPayload {
  version?: string;
  writable?: boolean;
  monitoring?: { mode?: string; poll_interval_seconds?: number };
  [key: string]: unknown;
}

// -------------------------------------------------------------------- access

export interface WebUserRow {
  id: number;
  username: string;
  role: 'admin' | 'operator' | 'viewer';
  disabled: number;
  member_id: number | null;
  scope: 'all' | 'self';
  must_change_credential: number;
  last_login_at: string | null;
  expires_at: string | null;
  created_at: string;
}

export interface MemberLinkedHost {
  host_name: string;
  username: string;
  status: string;
}

export interface MemberRow {
  id: number;
  display_name: string;
  status: string;
  email: string | null;
  student_id: string | null;
  note: string | null;
  research_group: string | null;
  cohort: string | null;
  identity: string | null;
  login_username?: string | null;
  /** Platform login name plus every server login name recorded as an alias. */
  usernames?: string[];
  account_count?: number;
  linked_hosts?: MemberLinkedHost[];
  token_count?: number;
  created_at?: string;
}

export interface AccessHostOption {
  name: string;
  group: string;
  tags: string[];
  allow_user_write: boolean;
  sudo_ok: boolean;
}

export interface AccessOptionsResponse {
  hosts: AccessHostOption[];
  members: MemberRow[];
  write_enabled?: boolean;
}

export interface AccountLinkRow {
  id: number;
  host_name: string;
  username: string;
  member_id: number | null;
  display_name?: string | null;
  status: string;
  source: string | null;
  confidence: number;
  manual: number;
  last_seen_at: string | null;
  updated_at?: string;
}

/** A member-raised account binding request awaiting an admin decision. */
export interface LinkRequestRow {
  id: number;
  member_id: number;
  display_name?: string | null;
  host_name: string;
  username: string;
  note?: string | null;
  status: 'pending' | 'approved' | 'rejected';
  created_at: string;
  created_by?: string | null;
  handled_at?: string | null;
  handled_by?: string | null;
  handle_note?: string | null;
}

export interface ApiTokenRow {
  id: number;
  name: string;
  role: string;
  scope: string;
  member_id: number | null;
  member_name?: string | null;
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  created_by: string | null;
}

export interface LifecycleRow {
  host_name: string;
  username: string;
  member_id: number | null;
  display_name: string | null;
  status: string;
  expires_at: string | null;
  last_seen_at: string | null;
  disabled_at: string | null;
}

// ---------------------------------------------------------- container ownership

/** One host account that may own a container binding. */
export interface ContainerAccount {
  link_id: number;
  member_id: number;
  display_name: string;
  account: string;
  host: string;
}

/** The active binding of a container, if any. */
export interface ContainerBinding {
  id: number;
  kind: 'exclusive' | 'shared';
  display_name?: string | null;
  account?: string | null;
  link_id?: number | null;
}

/** One observed container on a host. */
export interface ContainerItem {
  host: string;
  /** First 12 characters of the full Docker id. */
  container_ref: string;
  name: string;
  running: boolean;
  /** Present when the collector reports GPU use for this container. */
  on_gpu?: boolean;
  binding?: ContainerBinding | null;
}

/** `GET /api/containers?host=…` payload. */
export interface ContainersResponse {
  containers: ContainerItem[];
  quality: 'ok' | 'error' | 'unsupported';
  sampled_at: number;
  accounts: ContainerAccount[];
}

export type ClaimKind = 'claim' | 'release';
export type ClaimStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn';

/** One member-raised container claim or release request. */
export interface ContainerClaim {
  id: number;
  host: string;
  name: string;
  account?: string | null;
  display_name: string;
  kind: ClaimKind;
  status: ClaimStatus;
  reason?: string | null;
  created_at: string;
  member_id?: number;
  container_ref?: string | null;
  binding_id?: number;
  link_id?: number | null;
}

/** `GET /api/containers/claims` / `GET /api/my/containers` claims list. */
export interface ClaimsResponse {
  claims: ContainerClaim[];
}

/** A container the member currently owns (or a pending link can release). */
export interface MyContainerBinding {
  /** The active binding id (the server returns it as `id`). */
  id?: number;
  host: string;
  name: string | null;
  container_ref?: string | null;
  /** Older shape; prefer `id`. */
  binding_id?: number;
  kind?: 'exclusive' | 'shared';
  account?: string | null;
  display_name?: string | null;
  started_at?: string;
  /** Whether the container is currently in the host's running catalog. */
  running?: boolean;
}

/** A live container on a member's host that can be picked for claiming. */
export interface MyAvailableContainer {
  host: string;
  /** First 12 characters of the full Docker id (never the full id). */
  container_ref: string;
  name: string;
  on_gpu?: boolean;
}

/** Freshness/quality of one host's live container catalog for a member. */
export interface MyContainerCatalogStatus {
  host: string;
  quality: 'ok' | 'error' | 'unsupported';
  sampled_at: number;
  /** True only when the snapshot is ok and within the freshness window. */
  fresh: boolean;
}

/** `GET /api/my/containers` payload. */
export interface MyContainersResponse {
  containers: MyContainerBinding[];
  accounts: ContainerAccount[];
  claims: ContainerClaim[];
  /** Claimable live containers on the member's hosts (absent on older servers). */
  available?: MyAvailableContainer[];
  /** Per-host catalog freshness for the selection UI (absent on older servers). */
  catalogs?: MyContainerCatalogStatus[];
}
