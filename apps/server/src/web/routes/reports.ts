/**
 * 报表预览 / 立即发送 / 发送历史（P2-2，M5）。
 *
 *   GET  /api/reports/preview?variant=technical|executive|weekly
 *   GET  /api/reports/history
 *   POST /api/reports/send          { variant }
 *   GET  /reports                   报表页（`reports.html`）
 *
 * 手动预览和发送使用最近一次采集快照，周报使用历史汇总。测试可通过
 * `deps.buildReports` / `deps.sendReport` 注入桩，避免真实 SSH/SMTP。
 */
import type { Express, Request, Response } from 'express';

import type { AppConfig } from '../../config/config';
import { loadEffectiveSettings } from '../../config/service';
import { SECRET_SMTP_PASSWORD } from '../../config/secrets';
import { readSecretText } from '../../config/admin';
import {
  buildMessage,
  sendReport as defaultSendReport,
  type SmtpConfig,
} from '../../alerts/mailer';
import {
  buildDailyReport,
  generateWeeklyReport,
  type WeeklyReportConfigLike,
} from '../../report/assemble';
import { renderReport as defaultRenderReport } from '../../report/render';
import { emptyHostMetrics, type HostReport } from '../../collect/types';
import { snakeToCamelDeep } from '../../report/model';
import { getHostSnapshot, getHostCheckResults } from '../../storage/hosts';
import { recordReportRun, listReportRuns } from '../../storage/report-runs';
import {
  createReportSubscription,
  deleteReportSubscription,
  listReportSubscriptions,
  ReportSubscriptionError,
  reportKind,
  resolveReportRecipients,
  setReportSubscriptionEnabled,
} from '../../storage/report-subscriptions';
import { createTemplating, type Templating } from '../templating';
import { ENDPOINTS } from './registry';

type SqliteDatabase = import('better-sqlite3').Database;

export type ReportVariant = 'technical' | 'executive' | 'weekly';

const VARIANTS: ReportVariant[] = ['technical', 'executive', 'weekly'];

export interface BuiltReports {
  daily: ReturnType<typeof buildDailyReport>;
  weekly: ReturnType<typeof generateWeeklyReport>;
}

export interface ReportsRouteDeps {
  db: SqliteDatabase;
  config: AppConfig;
  templating?: Templating;
  appVersion?: string;
  /** Build the underlying report payloads for injected report sources. */
  buildReports?: (db: SqliteDatabase, config: AppConfig) => Promise<BuiltReports>;
  /** Deliver a rendered message (defaults to the mailer). */
  sendReport?: typeof defaultSendReport;
  /** Render a report (defaults to `report/render.ts`). */
  renderReport?: typeof defaultRenderReport;
}

type Obj = Record<string, unknown>;

function isPlainObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function section(settings: Record<string, unknown>, name: string): Record<string, unknown> {
  const value = settings[name];
  return isPlainObject(value) ? value : {};
}

function readString(obj: Record<string, unknown>, key: string, fallback: string): string {
  const value = obj[key];
  return typeof value === 'string' && value.trim() !== '' ? value : fallback;
}

function parseVariant(raw: unknown): ReportVariant | null {
  return VARIANTS.includes(raw as ReportVariant) ? (raw as ReportVariant) : null;
}

function snapshotReport(db: SqliteDatabase, server: AppConfig['servers'][number]): HostReport {
  const snapshot = getHostSnapshot(db, server.name);
  const metrics = emptyHostMetrics();
  if (snapshot) {
    Object.assign(metrics, snakeToCamelDeep(snapshot.metrics));
    metrics.collectedAt ??= snapshot.collected_at;
  }
  return {
    hostName: server.name,
    host: server.host,
    success: snapshot?.success ?? false,
    metrics,
    errors: snapshot ? snapshot.errors as HostReport['errors'] : [{ stage: 'snapshot', message: '暂无采集记录' }],
    checks: getHostCheckResults(db, server.name).map((check) => ({
      name: check.check_name, type: check.check_type, target: check.target, status: check.status,
      message: check.message, latencyMs: check.latency_ms, checkedAt: check.checked_at,
    })),
    users: [],
  };
}

async function buildSource(deps: ReportsRouteDeps, variant: ReportVariant) {
  const { db, config } = deps;
  if (deps.buildReports) {
    const built = await deps.buildReports(db, config);
    return variant === 'weekly' ? built.weekly : built.daily;
  }
  const settings = loadEffectiveSettings(db);
  const report = section(settings, 'report');
  if (variant === 'weekly') {
    return generateWeeklyReport(db, {
      tz: readString(section(settings, 'monitoring'), 'timezone', 'UTC'),
      config: snakeToCamelDeep(report.weekly) as WeeklyReportConfigLike,
    });
  }
  const reports = config.servers.map((server) => snapshotReport(db, server));
  if (!reports.some((row) => row.metrics.collectedAt)) {
    throw new Error('暂无采集快照，请先在主机清单中执行采集');
  }
  const subjectPrefix = readString(report, 'subject_prefix', '[Server Daily Report]');
  return buildDailyReport(reports, { generatedAt: new Date().toISOString(), subjectPrefix });
}

/** Resolve the SMTP transport from settings + DB secrets (mirrors wiring). */
function resolveSmtpConfig(db: SqliteDatabase, settings: Record<string, unknown>): SmtpConfig | null {
  const smtp = section(settings, 'smtp');
  const host = readString(smtp, 'host', '').trim();
  if (host === '') return null;
  const port = typeof smtp.port === 'number' ? smtp.port : 587;
  const username = readString(smtp, 'username', '');
  const useSsl = smtp.use_ssl === true;
  const fromAddr = readString(smtp, 'from_addr', '');
  const toAddrs = Array.isArray(smtp.to_addrs)
    ? (smtp.to_addrs as unknown[]).map((v) => String(v))
    : [];
  return {
    host,
    port,
    username,
    password: readSecretText(db, SECRET_SMTP_PASSWORD) ?? '',
    useSsl,
    fromAddr,
    toAddrs,
  };
}

export function registerReportsRoutes(app: Express, deps: ReportsRouteDeps): void {
  const templating =
    deps.templating ?? createTemplating({ appVersion: deps.appVersion ?? deps.config.appVersion });
  const render = deps.renderReport ?? defaultRenderReport;
  const send = deps.sendReport ?? defaultSendReport;

  const preview = async (req: Request, res: Response): Promise<void> => {
    const variant = parseVariant(req.query.variant);
    if (variant === null) {
      res.status(400).json({ error: 'invalid_variant' });
      return;
    }
    try {
      const rendered = render(await buildSource(deps, variant), variant);
      res.json({ variant, subject: rendered.subject, text: rendered.textBody, html: rendered.htmlBody });
    } catch (err) {
      res.status(500).json({ error: 'preview_failed', message: (err as Error).message });
      return;
    }
  };

  const history = (_req: Request, res: Response): void => {
    res.json({ runs: listReportRuns(deps.db, 50) });
  };

  const sendNow = async (req: Request, res: Response): Promise<void> => {
    const body = req.body ?? {};
    const variant = parseVariant((body as Record<string, unknown>).variant);
    if (variant === null) {
      res.status(400).json({ error: 'invalid_variant' });
      return;
    }
    const settings = loadEffectiveSettings(deps.db) as unknown as Record<string, unknown>;
    const smtp = resolveSmtpConfig(deps.db, settings);
    const needsSecret = smtp !== null && smtp.username.trim() !== '';
    const smtpReady = smtp !== null && (!needsSecret || (smtp.password ?? '') !== '');
    if (!smtpReady) {
      res.status(400).json({ error: 'smtp_not_configured', message: '尚未配置 SMTP 邮件服务器' });
      return;
    }
    const kind = variant === 'weekly' ? 'weekly' : variant === 'executive' ? 'executive' : 'daily';
    let recipients: string[] = [];
    try {
      const rendered = render(await buildSource(deps, variant), variant);
      const executive = section(section(settings, 'report'), 'executive').to_addrs;
      const defaults = variant === 'executive' && Array.isArray(executive) && executive.length
        ? executive.map(String) : smtp.toAddrs;
      recipients = resolveReportRecipients(deps.db, kind, defaults);
      if (!recipients.length) throw new Error('请先在邮件设置中填写收件人');
      await send(
        smtp,
        buildMessage({
          subject: rendered.subject,
          fromAddr: smtp.fromAddr,
          toAddrs: recipients,
          textBody: rendered.textBody,
          htmlBody: rendered.htmlBody,
        }),
      );
      recordReportRun(deps.db, { kind, variant, status: 'sent', recipients });
      res.json({ ok: true, variant, subject: rendered.subject });
    } catch (err) {
      const message = (err as Error).message;
      try {
        recordReportRun(deps.db, { kind, variant, status: 'error', error: message, recipients });
      } catch {
        /* history write must not mask the send error */
      }
      res.status(502).json({ error: 'send_failed', message });
    }
  };

  const page = (_req: Request, res: Response): void => {
    templating.renderPage(res, 'reports.html', { active_page: 'reports' });
  };

  const subscriptionError = (res: Response, error: unknown): boolean => {
    if (!(error instanceof ReportSubscriptionError)) return false;
    const status = error.code === 'not_found' || error.code === 'member_not_found' ? 404 : error.code === 'duplicate_subscription' ? 409 : 400;
    res.status(status).json({ error: error.code, message: error.message });
    return true;
  };

  app.get(ENDPOINTS.api_report_subscriptions, (req, res) => {
    const rawKind = req.query.kind;
    let kind: ReturnType<typeof reportKind> | null = null;
    if (rawKind !== undefined && rawKind !== '') {
      try {
        kind = reportKind(rawKind);
      } catch (error) {
        if (subscriptionError(res, error)) return;
        throw error;
      }
    }
    res.json({ subscriptions: listReportSubscriptions(deps.db, { kind }) });
  });

  app.post(ENDPOINTS.api_report_subscriptions, (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const subscription = createReportSubscription(deps.db, {
        reportKind: body.report_kind,
        memberId: body.member_id,
        email: body.email,
        enabled: body.enabled,
      });
      res.status(201).json({ subscription });
    } catch (error) {
      if (subscriptionError(res, error)) return;
      throw error;
    }
  });

  app.patch(ENDPOINTS.api_report_subscription, (req, res) => {
    try {
      const id = Number(req.params['id']);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      const enabled = (req.body as Record<string, unknown> | undefined)?.enabled;
      if (typeof enabled !== 'boolean') {
        res.status(400).json({ error: 'invalid_enabled' });
        return;
      }
      res.json({ subscription: setReportSubscriptionEnabled(deps.db, id, enabled) });
    } catch (error) {
      if (subscriptionError(res, error)) return;
      throw error;
    }
  });

  app.delete(ENDPOINTS.api_report_subscription, (req, res) => {
    const id = Number(req.params['id']);
    if (!Number.isInteger(id) || id <= 0 || !deleteReportSubscription(deps.db, id)) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.status(204).end();
  });

  app.get('/api/reports/preview', preview);
  app.get('/api/reports/history', history);
  app.post('/api/reports/send', sendNow);
  app.get('/reports', page);
}
