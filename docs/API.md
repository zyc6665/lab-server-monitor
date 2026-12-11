# HTTP API 文档

> 自动生成，请勿手工编辑。运行 `pnpm --filter servermonitor-backend run api:doc` 重新生成。
> 端点注册表来源：`apps/server/src/web/routes/registry.ts`。

- API 端点：107 个
- 页面路由：23 个
- 运行时可通过 `GET /api/system/endpoints` 获取 JSON 版本。

## API 端点

| 名称 | 路径 |
| --- | --- |
| `api_change_password` | `/api/settings/password` |
| `api_operations` | `/api/operations` |
| `api_overview` | `/api/overview` |
| `api_overview_capacity` | `/api/overview/capacity` |
| `api_overview_history` | `/api/overview/history` |
| `api_overview_alert_history` | `/api/overview/alert-history` |
| `api_overview_report` | `/api/overview/report` |
| `api_compute` | `/api/compute` |
| `api_my_summary` | `/api/my/summary` |
| `api_alerts` | `/api/alerts` |
| `api_alert_detail` | `/api/alerts/{alert_id}` |
| `api_alert_context` | `/api/alerts/{alert_id}/context` |
| `api_ack_alert` | `/api/alerts/{alert_id}/ack` |
| `api_assign_alert` | `/api/alerts/{alert_id}/assign` |
| `api_resolve_alert` | `/api/alerts/{alert_id}/resolve` |
| `api_note_alert` | `/api/alerts/{alert_id}/note` |
| `api_add_maintenance` | `/api/alerts/maintenance` |
| `api_delete_maintenance` | `/api/alerts/maintenance/{silence_id}` |
| `api_list_silences` | `/api/settings/silences` |
| `api_add_silence` | `/api/settings/silences` |
| `api_delete_silence` | `/api/settings/silences/{silence_id}` |
| `probe_host_settings` | `/api/settings/hosts/probe` |
| `api_host` | `/api/host/{name}` |
| `api_host_report` | `/api/host/{name}/report` |
| `api_host_history` | `/api/host/{name}/history` |
| `api_disk_health_history` | `/api/disk-health/history` |
| `api_host_collection_status` | `/api/settings/hosts/collection-status` |
| `api_list_hosts` | `/api/settings/hosts` |
| `api_upsert_host` | `/api/settings/hosts/{name}` |
| `api_delete_host` | `/api/settings/hosts/{name}` |
| `api_preview_host_import` | `/api/settings/hosts/import/preview` |
| `api_ssh_config_preview` | `/api/settings/hosts/ssh-config` |
| `api_ssh_config_import` | `/api/settings/hosts/ssh-config/import` |
| `api_import_hosts` | `/api/settings/hosts/import` |
| `api_test_hosts_batch` | `/api/settings/hosts/test-batch` |
| `api_probe_saved_host` | `/api/settings/hosts/{name}/probe` |
| `api_test_saved_host_check` | `/api/settings/hosts/{name}/checks/test` |
| `api_host_container_stats` | `/api/host/{name}/containers/stats` |
| `api_run_host_checks` | `/api/host/{name}/checks/run` |
| `api_collect_saved_host` | `/api/settings/hosts/{name}/collect` |
| `api_collect_saved_hosts` | `/api/settings/hosts/collect` |
| `api_copy_host` | `/api/settings/hosts/{name}/copy` |
| `api_get_settings` | `/api/settings` |
| `api_put_settings_section` | `/api/settings/{section}` |
| `api_settings_history` | `/api/settings/history` |
| `api_test_ssh` | `/api/settings/test-ssh` |
| `api_test_email` | `/api/settings/test-email` |
| `api_test_desktop` | `/api/settings/test-desktop` |
| `api_test_webhook` | `/api/settings/test-webhook` |
| `api_system_host_keys` | `/api/system/host-keys` |
| `api_system_host_key_forget` | `/api/system/host-keys/{hostname}` |
| `api_system_health` | `/api/system/health` |
| `api_system_endpoints` | `/api/system/endpoints` |
| `api_sftp_list` | `/api/sftp/list` |
| `api_sftp_download` | `/api/sftp/download` |
| `api_sftp_upload` | `/api/sftp/upload` |
| `api_sftp_mkdir` | `/api/sftp/mkdir` |
| `api_slurm` | `/api/slurm` |
| `api_inventory` | `/api/inventory` |
| `api_inventory_host` | `/api/inventory/{host_name}` |
| `api_access_users` | `/api/access/users` |
| `api_access_user` | `/api/access/users/{user_id}` |
| `api_access_user_create` | `/api/access/users` |
| `api_access_users_bulk` | `/api/access/users/bulk` |
| `api_access_members` | `/api/access/members` |
| `api_access_member` | `/api/access/members/{member_id}` |
| `api_access_member_aliases` | `/api/access/members/{member_id}/aliases` |
| `api_access_member_alias` | `/api/access/members/{member_id}/aliases/{alias_id}` |
| `api_access_links` | `/api/access/links` |
| `api_access_link_ignore` | `/api/access/links/ignore` |
| `api_access_link_unlink` | `/api/access/links/unlink` |
| `api_access_links_reconcile` | `/api/access/links/reconcile` |
| `api_access_options` | `/api/access/options` |
| `api_system_audit` | `/api/system/audit` |
| `api_system_storage` | `/api/system/storage` |
| `api_system_maintenance` | `/api/system/maintenance` |
| `api_system_backup` | `/api/system/backup` |
| `api_system_restore` | `/api/system/restore` |
| `api_system_config_export` | `/api/system/config-export` |
| `api_system_tasks` | `/api/system/tasks` |
| `api_system_task_runs` | `/api/system/tasks/{name}/runs` |
| `api_run_system_task` | `/api/system/tasks/{name}/run` |
| `api_events` | `/api/events` |
| `api_reports_preview` | `/api/reports/preview` |
| `api_reports_history` | `/api/reports/history` |
| `api_reports_send` | `/api/reports/send` |
| `api_logs` | `/api/logs` |
| `api_logs_download` | `/api/logs/download` |
| `api_runtime` | `/api/runtime` |
| `api_users` | `/api/users` |
| `api_users_refresh` | `/api/users/refresh` |
| `api_users_history` | `/api/users/history` |
| `api_users_top` | `/api/users/top` |
| `api_users_refresh_status` | `/api/users/refresh-status` |
| `api_users_baseline_remove` | `/api/users/baseline/remove` |
| `api_users_plan` | `/api/users/plan` |
| `api_users_execute` | `/api/users/execute` |
| `api_users_execute_status` | `/api/users/execute/status` |
| `api_users_bulk_plan` | `/api/users/bulk/plan` |
| `api_users_bulk_execute` | `/api/users/bulk/execute` |
| `api_users_bulk_status` | `/api/users/bulk/status` |
| `api_users_operations` | `/api/users/operations` |
| `create_ssh_session` | `/api/ssh/sessions` |
| `ssh_terminal_input` | `/api/ssh/sessions/{session_id}/input` |
| `ssh_terminal_resize` | `/api/ssh/sessions/{session_id}/resize` |
| `ssh_terminal_close` | `/api/ssh/sessions/{session_id}` |
| `ssh_terminal_stream` | `/api/ssh/sessions/{session_id}/stream` |

## 页面路由

| 名称 | 路径 |
| --- | --- |
| `overview_page` | `/` |
| `operations_page` | `/operations` |
| `hosts_page` | `/hosts` |
| `host_page` | `/host/{name}` |
| `alerts_page` | `/alerts` |
| `disk_health_page` | `/disk-health` |
| `compute_page` | `/compute` |
| `my_page` | `/my` |
| `users_page` | `/users` |
| `settings_page` | `/settings` |
| `terminal_page` | `/terminal` |
| `tasks_page` | `/tasks` |
| `reports_page` | `/reports` |
| `audit_page` | `/audit` |
| `access_page` | `/access` |
| `inventory_page` | `/inventory` |
| `slurm_page` | `/slurm` |
| `setup` | `/setup` |
| `login` | `/login` |
| `login_submit` | `/login` |
| `logout` | `/logout` |
| `metrics` | `/metrics` |
| `static` | `/static/{filename}` |
