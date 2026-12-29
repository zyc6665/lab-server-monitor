import type { Express } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import type { AppConfig } from '../../src/config/config';
import { createWebUser } from '../../src/auth/users';
import { createEventBus } from '../../src/runtime/event-bus';
import { insertAlert, insertSilence } from '../../src/storage/alerts';
import { createApiToken } from '../../src/storage/api-tokens';
import { listAudit } from '../../src/storage/audit';
import { saveHostSnapshot } from '../../src/storage/hosts';
import { createMember, linkAccountToMember } from '../../src/storage/members';
import { createServerApp } from '../../src/web/composition';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { ContainerSnapshotLike } from '../../src/web/routes/containers';
import type { SessionManager } from '../../src/web/session';
import type { TasksScheduler } from '../../src/web/routes/tasks';
import { cleanupStorageTests, freshDb, type FreshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const CONTAINER_ID_A = 'a'.repeat(64);
const CONTAINER_ID_B = 'b'.repeat(64);

function makeConfig(): AppConfig {
  return {
    appVersion: '0.21.10-test',
    logDir: '',
    servers: [
      {
        name: 'gpu-1',
        host: '10.0.0.11',
        port: 22,
        username: 'monitor',
        group: 'A100',
        tags: ['a100'],
        auth: { type: 'password', password: 'secret' },
      },
      {
        name: 'gpu-2',
        host: '10.0.0.12',
        port: 22,
        username: 'monitor',
        group: '4090',
        tags: ['4090'],
        auth: { type: 'password', password: 'secret' },
      },
    ],
  } as unknown as AppConfig;
}

function makeRpc(method: string, params?: unknown, id: number | null = 1) {
  return {
    jsonrpc: '2.0',
    ...(id === null ? {} : { id }),
    method,
    ...(params === undefined ? {} : { params }),
  };
}

async function mcpCall(app: Express, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await request(app)
    .post('/mcp')
    .set('Authorization', `Bearer ${token}`)
    .send(makeRpc('tools/call', { name, arguments: args }));
  expect(res.status).toBe(200);
  const result = res.body.result as { isError: boolean; content: Array<{ type: string; text: string }> };
  return {
    isError: result.isError,
    data: JSON.parse(result.content[0].text),
    raw: res.body,
  };
}

function seedFixture(fresh: FreshDb, opts: { apiOnly?: boolean } = {}) {
  setAdminPassword(fresh.db, { newPassword: 'correcthorse', username: 'admin' });
  const alice = createMember(fresh.db, { displayName: 'Alice', email: 'alice@lab.edu', identity: 'student' });
  const bob = createMember(fresh.db, { displayName: 'Bob', email: 'bob@lab.edu', identity: 'student' });
  const aliceUser = createWebUser(fresh.db, {
    username: 'alice',
    password: 'password123',
    role: 'viewer',
    scope: 'self',
    memberId: alice.id,
  });
  const aliceLink = linkAccountToMember(fresh.db, 'gpu-1', 'alice_linux', alice.id, 'admin');
  linkAccountToMember(fresh.db, 'gpu-2', 'bob_linux', bob.id, 'admin');

  const nowIso = new Date().toISOString();
  fresh.db.prepare(
    `INSERT INTO host_user_snapshot (host_name, username, uid, gid, home, shell, in_sudo, in_docker, collected_at)
     VALUES (?, ?, 1001, 1001, '/home/alice_linux', '/bin/bash', 0, 1, ?)`,
  ).run('gpu-1', 'alice_linux', nowIso);
  saveHostSnapshot(fresh.db, {
    host_name: 'gpu-1',
    collected_at: nowIso,
    online: 1,
    metrics: {
      cpu_usage_percent: 32.5,
      memory_total_mb: 65536,
      memory_used_mb: 16384,
      logged_in_users: [
        { username: 'alice_linux', sessions: 1 },
        { username: 'other_user', sessions: 1 },
      ],
    },
  });
  saveHostSnapshot(fresh.db, {
    host_name: 'gpu-2',
    collected_at: nowIso,
    online: 1,
    metrics: { cpu_usage_percent: 80.0 },
  });

  const aliceAlertId = insertAlert(fresh.db, {
    host_name: 'gpu-1',
    category: 'users',
    severity: 'warning',
    title: '家目录超额',
    message: 'alice_linux /home 占用过高',
    fingerprint: 'user-home:gpu-1:alice_linux',
  });
  const systemAlertId = insertAlert(fresh.db, {
    host_name: 'gpu-2',
    category: 'system',
    severity: 'critical',
    title: 'CPU 过高',
    message: 'gpu-2 CPU 持续 95%',
    fingerprint: 'cpu:gpu-2',
  });

  const eventBus = createEventBus();
  const now = Date.now();
  eventBus.live.append('gpu-1', {
    sampled_at: now,
    interval_ms: 5000,
    quality: 'ok',
    gpus: [
      {
        uuid: 'GPU-1111-AAAA',
        index: 0,
        name: 'NVIDIA A100',
        util: 15,
        temperature: 42,
        used_mb: 1024,
        total_mb: 81920,
      },
    ],
    jobs: [],
    jobs_quality: 'ok',
  }, now);

  const snapshots: Record<string, ContainerSnapshotLike> = {
    'gpu-1': {
      instance: 'inst-gpu-1',
      sampled_at: Date.now(),
      quality: 'ok',
      containers: [
        { id: CONTAINER_ID_A, name: 'alice-train' },
        { id: CONTAINER_ID_B, name: 'shared-jupyter' },
      ],
    },
  };

  const runTaskNow = vi.fn(async (name: string) => {
    if (name === 'missing') {
      const err = new Error('unknown');
      err.name = 'TaskNotFoundError';
      throw err;
    }
    return { runId: 42 };
  });
  const scheduler: TasksScheduler = {
    taskInfos: () => [
      {
        name: 'poll',
        schedule: '每 10 分钟',
        next_run_at: nowIso,
        running: false,
      } as never,
    ],
    isRunning: () => false,
    runTaskNow,
  };

  const config = makeConfig();
  const app = createServerApp({
    db: fresh.db,
    config,
    mountStatic: false,
    apiOnly: opts.apiOnly ?? true,
    eventBus,
    deps: {
      tasks: { scheduler },
      containers: {
        getContainerSnapshot: (host) => snapshots[host],
        getOnGpuContainers: (host) => (host === 'gpu-1' ? new Set([CONTAINER_ID_A]) : new Set()),
      },
    },
  });

  const viewerToken = createApiToken(fresh.db, {
    name: 'alice-mcp',
    role: 'viewer',
    scope: 'self',
    memberId: alice.id,
  }).token;
  const operatorToken = createApiToken(fresh.db, {
    name: 'ops-mcp',
    role: 'operator',
    scope: 'all',
  }).token;
  const adminToken = createApiToken(fresh.db, {
    name: 'admin-mcp',
    role: 'admin',
    scope: 'all',
  }).token;

  return {
    app,
    alice,
    bob,
    aliceUser,
    aliceLink,
    aliceAlertId,
    systemAlertId,
    viewerToken,
    operatorToken,
    adminToken,
    runTaskNow,
  };
}

describe('MCP Streamable HTTP endpoint (/mcp)', () => {
  it('enforces bearer authentication, works under apiOnly, and keeps REST tokens read-only', async () => {
    const fresh = freshDb();
    const { app, viewerToken } = seedFixture(fresh, { apiOnly: true });

    // Missing / invalid token -> 401
    const noAuth = await request(app).post('/mcp').send(makeRpc('ping'));
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers['www-authenticate']).toContain('Bearer');

    const badAuth = await request(app)
      .post('/mcp')
      .set('Authorization', 'Bearer smk_invalid')
      .send(makeRpc('ping'));
    expect(badAuth.status).toBe(401);

    // GET /mcp -> 405, DELETE /mcp -> 200
    const getRes = await request(app).get('/mcp').set('Authorization', `Bearer ${viewerToken}`);
    expect(getRes.status).toBe(405);
    const delRes = await request(app).delete('/mcp').set('Authorization', `Bearer ${viewerToken}`);
    expect(delRes.status).toBe(200);

    // initialize + notification + ping
    const init = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send(makeRpc('initialize', { protocolVersion: '2025-06-18' }));
    expect(init.status).toBe(200);
    expect(init.body.result.protocolVersion).toBe('2025-06-18');
    expect(init.body.result.serverInfo.name).toBe('lab-server-monitor');

    const notif = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send(makeRpc('notifications/initialized', undefined, null));
    expect(notif.status).toBe(202);

    const ping = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send(makeRpc('ping'));
    expect(ping.status).toBe(200);
    expect(ping.body.result).toEqual({});

    // Existing REST writes MUST still reject smk_ tokens with 403 read_only_token
    const restWrite = await request(app)
      .post('/api/my/link-requests')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ host_name: 'gpu-2', username: 'alice_linux' });
    expect(restWrite.status).toBe(403);
    expect(restWrite.body.error).toBe('read_only_token');
  });

  it('filters tools/list by role and member binding and blocks unauthorized tool calls with audit', async () => {
    const fresh = freshDb();
    const { app, viewerToken, operatorToken, adminToken } = seedFixture(fresh);

    const listNames = async (token: string): Promise<string[]> => {
      const res = await request(app)
        .post('/mcp')
        .set('Authorization', `Bearer ${token}`)
        .send(makeRpc('tools/list'));
      expect(res.status).toBe(200);
      return (res.body.result.tools as Array<{ name: string }>).map((t) => t.name);
    };

    const viewerTools = await listNames(viewerToken);
    expect(viewerTools).toContain('hosts_list');
    expect(viewerTools).toContain('my_containers_list');
    expect(viewerTools).toContain('reservation_create');
    expect(viewerTools).not.toContain('alert_resolve');
    expect(viewerTools).not.toContain('tasks_list');
    expect(viewerTools).not.toContain('task_run');
    expect(viewerTools).not.toContain('admin_web_users_list');

    const opTools = await listNames(operatorToken);
    expect(opTools).toContain('alert_resolve');
    expect(opTools).toContain('tasks_list');
    expect(opTools).not.toContain('task_run');
    expect(opTools).not.toContain('admin_web_users_list');
    // Unbound operator token does not list member-only self tools
    expect(opTools).not.toContain('my_containers_list');

    const adminTools = await listNames(adminToken);
    expect(adminTools).toContain('task_run');
    expect(adminTools).toContain('admin_web_users_list');
    expect(adminTools).toContain('admin_link_request_decide');
    expect(adminTools).toContain('admin_container_claim_decide');

    // Direct invocation by viewer to admin tool -> forbidden + audited
    const denied = await mcpCall(app, viewerToken, 'task_run', { name: 'poll' });
    expect(denied.isError).toBe(true);
    expect(denied.data.error).toBe('forbidden');

    const audits = listAudit(fresh.db, { action: 'mcp:task_run' });
    expect(audits).toHaveLength(1);
    expect(audits[0].actor).toBe('token:alice-mcp');
    expect(audits[0].result).toBe('denied:role_required=admin');
  });

  it('enforces host scope and sanitizes IP/other-user data across hosts_list, host_detail, and disk_health', async () => {
    const fresh = freshDb();
    const { app, viewerToken, operatorToken } = seedFixture(fresh);

    const viewerHosts = await mcpCall(app, viewerToken, 'hosts_list');
    expect(viewerHosts.isError).toBe(false);
    expect(viewerHosts.data.hosts.map((h: { name: string }) => h.name)).toEqual(['gpu-1']);
    expect(viewerHosts.data.hosts[0].host).toBeUndefined();
    expect(viewerHosts.data.hosts[0].gpus[0].uuid).toBe('GPU-1111-AAAA');

    const opHosts = await mcpCall(app, operatorToken, 'hosts_list');
    expect(opHosts.data.hosts.map((h: { name: string }) => h.name)).toEqual(['gpu-1', 'gpu-2']);

    // Viewer cannot inspect unbound host gpu-2
    const deniedDetail = await mcpCall(app, viewerToken, 'host_detail', { host: 'gpu-2' });
    expect(deniedDetail.isError).toBe(true);
    expect(deniedDetail.data.error).toBe('forbidden');

    // Viewer host_detail strips IP and other users' rows
    const detail = await mcpCall(app, viewerToken, 'host_detail', { host: 'gpu-1' });
    expect(detail.isError).toBe(false);
    expect(detail.data.host).toBeUndefined();
    expect(detail.data.live_gpus.gpus[0].uuid).toBe('GPU-1111-AAAA');
    expect(detail.data.metrics.logged_in_users).toEqual([{ username: 'alice_linux', sessions: 1 }]);

    const disk = await mcpCall(app, viewerToken, 'disk_health');
    expect(disk.isError).toBe(false);
    expect(disk.data.hosts.map((h: { name: string }) => h.name)).toEqual(['gpu-1']);
  });

  it('supports end-to-end container search, claim, admin approval, and link request workflow', async () => {
    const fresh = freshDb();
    const { app, viewerToken, adminToken, aliceLink } = seedFixture(fresh);

    // Search GPU containers on bound host
    const search = await mcpCall(app, viewerToken, 'containers_search', { on_gpu: true });
    expect(search.isError).toBe(false);
    expect(search.data.containers).toHaveLength(1);
    expect(search.data.containers[0]).toMatchObject({
      host: 'gpu-1',
      name: 'alice-train',
      container_ref: CONTAINER_ID_A.slice(0, 12),
      on_gpu: true,
    });

    // Submit container claim
    const claim = await mcpCall(app, viewerToken, 'container_claim_submit', {
      host: 'gpu-1',
      link_id: aliceLink.id,
      name: 'alice-train',
      reason: '训练任务容器',
    });
    expect(claim.isError).toBe(false);
    const claimId = claim.data.claim.id as number;

    // Admin reviews and approves container claim
    const queue = await mcpCall(app, adminToken, 'admin_container_claims_list', { status: 'pending' });
    expect(queue.data.claims.some((c: { id: number }) => c.id === claimId)).toBe(true);

    const approved = await mcpCall(app, adminToken, 'admin_container_claim_decide', {
      claim_id: claimId,
      decision: 'approve',
      reason: '核对无误',
    });
    expect(approved.isError).toBe(false);
    expect(approved.data.claim.status).toBe('approved');

    // Member now sees the bound container in my_containers_list
    const mine = await mcpCall(app, viewerToken, 'my_containers_list');
    expect(mine.data.containers).toHaveLength(1);
    expect(mine.data.containers[0].name).toBe('alice-train');

    // Account link request -> admin approve
    const links = await mcpCall(app, viewerToken, 'my_links');
    expect(links.data.available_hosts).toEqual(['gpu-1', 'gpu-2']);

    const reqSubmit = await mcpCall(app, viewerToken, 'link_request_submit', {
      host_name: 'gpu-2',
      username: 'alice_4090',
      note: '4090 节点账号',
    });
    expect(reqSubmit.isError).toBe(false);
    const requestId = reqSubmit.data.request.id as number;

    const myReqs = await mcpCall(app, viewerToken, 'my_link_requests', { status: 'pending' });
    expect(myReqs.data.requests).toHaveLength(1);

    const decided = await mcpCall(app, adminToken, 'admin_link_request_decide', {
      request_id: requestId,
      decision: 'approve',
      note: '已核实',
    });
    expect(decided.isError).toBe(false);
    expect(decided.data.request.status).toBe('approved');
  });

  it('supports GPU reservations, scoped alert actions, tasks, and admin user/member tools', async () => {
    const fresh = freshDb();
    const {
      app,
      viewerToken,
      operatorToken,
      adminToken,
      aliceUser,
      aliceAlertId,
      systemAlertId,
      runTaskNow,
    } = seedFixture(fresh);

    // GPU reservation create + cancel
    const startsAt = new Date(Date.now() + 60_000).toISOString();
    const reserved = await mcpCall(app, viewerToken, 'reservation_create', {
      host: 'gpu-1',
      uuid: 'GPU-1111-AAAA',
      minutes: 60,
      starts_at: startsAt,
    });
    expect(reserved.isError).toBe(false);
    const resId = reserved.data.items[0].id as number;

    const cancelled = await mcpCall(app, viewerToken, 'reservation_cancel', { id: resId });
    expect(cancelled.isError).toBe(false);

    // Alerts: viewer sees only own account alert, cannot ack system alert on gpu-2
    const viewerAlerts = await mcpCall(app, viewerToken, 'alerts_list', { status: 'active' });
    expect(viewerAlerts.data.alerts.map((a: { id: number }) => a.id)).toEqual([aliceAlertId]);

    const deniedAck = await mcpCall(app, viewerToken, 'alert_ack', { alert_id: systemAlertId });
    expect(deniedAck.isError).toBe(true);
    expect(deniedAck.data.error).toBe('forbidden');

    const ownAck = await mcpCall(app, viewerToken, 'alert_ack', {
      alert_id: aliceAlertId,
      note: '正在清理缓存',
    });
    expect(ownAck.isError).toBe(false);
    expect(ownAck.data.changed).toBe(true);

    // Operator resolves system alert and inspects tasks
    const resolved = await mcpCall(app, operatorToken, 'alert_resolve', {
      alert_id: systemAlertId,
      note: '负载已恢复',
    });
    expect(resolved.isError).toBe(false);

    const tasks = await mcpCall(app, operatorToken, 'tasks_list');
    expect(tasks.isError).toBe(false);
    expect(tasks.data.scheduler_active).toBe(true);
    expect(tasks.data.total).toBeGreaterThan(0);

    // Admin triggers task_run
    const triggered = await mcpCall(app, adminToken, 'task_run', { name: 'poll' });
    expect(triggered.isError).toBe(false);
    expect(triggered.data).toEqual({ ok: true, name: 'poll', run_id: 42 });
    expect(runTaskNow).toHaveBeenCalledWith('poll');

    // Admin user & member management
    const webUsers = await mcpCall(app, adminToken, 'admin_web_users_list');
    expect(webUsers.isError).toBe(false);
    expect(webUsers.data.users.some((u: { username: string }) => u.username === 'alice')).toBe(true);
    expect(webUsers.data.users[0].password_hash).toBeUndefined();

    const updatedUser = await mcpCall(app, adminToken, 'admin_web_user_update', {
      user_id: aliceUser.id,
      expires_at: '2027-06-30',
    });
    expect(updatedUser.isError).toBe(false);
    expect(updatedUser.data.user.expires_at).toBe('2027-06-30');

    const createdMember = await mcpCall(app, adminToken, 'admin_member_create', {
      display_name: 'Carol',
      identity: 'student',
      server_usernames: ['carol_gpu'],
    });
    expect(createdMember.isError).toBe(false);
    expect(createdMember.data.usernames).toContain('carol_gpu');

    const lifecycle = await mcpCall(app, adminToken, 'admin_lifecycle_summary');
    expect(lifecycle.isError).toBe(false);
    expect(lifecycle.data.summary).toBeDefined();
  });

  it('lets linked members create, use on /mcp, and revoke personal viewer/self tokens via /api/my/tokens', async () => {
    const fresh = freshDb();
    const { app, alice, aliceUser, adminToken } = seedFixture(fresh);
    const cookie = (app.locals.session as SessionManager).createCookie({
      logged_in: true,
      user_id: aliceUser.id,
      username: aliceUser.username,
      role: 'viewer',
      scope: 'self',
      member_id: alice.id,
      session_version: aliceUser.session_version,
      csrf_token: 'alice-csrf',
    });

    const created = await request(app)
      .post('/api/my/tokens')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 'alice-csrf')
      .send({ name: 'my-cursor' });
    expect(created.status).toBe(201);
    expect(created.body.token).toMatch(/^smk_/);
    expect(created.body.record).toMatchObject({
      name: 'my-cursor',
      role: 'viewer',
      scope: 'self',
      member_id: alice.id,
    });

    // Personal token works on /mcp immediately
    const hosts = await mcpCall(app, created.body.token, 'hosts_list');
    expect(hosts.isError).toBe(false);
    expect(hosts.data.hosts).toHaveLength(1);

    // Listing personal tokens never exposes admin tokens
    const list = await request(app).get('/api/my/tokens').set('Cookie', cookie);
    expect(list.status).toBe(200);
    expect(list.body.tokens.map((t: { name: string }) => t.name)).toContain('my-cursor');
    expect(list.body.tokens.map((t: { name: string }) => t.name)).not.toContain('admin-mcp');

    // Revoking invalidates the token on /mcp
    const del = await request(app)
      .delete(`/api/my/tokens/${created.body.record.id}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 'alice-csrf');
    expect(del.status).toBe(200);

    const afterRevoke = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${created.body.token}`)
      .send(makeRpc('ping'));
    expect(afterRevoke.status).toBe(401);

    // Sanity: admin token still unaffected
    const adminPing = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${adminToken}`)
      .send(makeRpc('ping'));
    expect(adminPing.status).toBe(200);
  });

  it('lets an administrator bind a personal lab member profile in-place and use both admin and personal features', async () => {
    const fresh = freshDb();
    const { app, alice } = seedFixture(fresh);
    const agent = request.agent(app);

    const login = await agent
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'correcthorse' });
    expect(login.status).toBe(200);

    const meBefore = await agent.get('/api/auth/me');
    expect(meBefore.status).toBe(200);
    expect(meBefore.body.member_id).toBeNull();
    const csrf = meBefore.body.csrf_token as string;

    // Before linking a member, /api/my/containers reports member_not_linked
    const containersBefore = await agent.get('/api/my/containers');
    expect(containersBefore.status).toBe(403);
    expect(containersBefore.body.error).toBe('member_not_linked');

    // Admin creates & links their own member profile via POST /api/my/member
    const linked = await agent
      .post('/api/my/member')
      .set('X-CSRF-Token', csrf)
      .send({
        display_name: 'Admin Member',
        email: 'admin@lab.edu',
        server_usernames: 'admin_linux',
      });
    expect(linked.status).toBe(201);
    expect(linked.body.member_id).toBeGreaterThan(0);

    // Session cookie was refreshed in-place — no logout, /api/auth/me & /api/my/* work immediately
    const meAfter = await agent.get('/api/auth/me');
    expect(meAfter.status).toBe(200);
    expect(meAfter.body.member_id).toBe(linked.body.member_id);

    const profile = await agent.get('/api/my/profile');
    expect(profile.status).toBe(200);
    expect(profile.body.member_id).toBe(linked.body.member_id);

    const containersAfter = await agent.get('/api/my/containers');
    expect(containersAfter.status).toBe(200);

    const linksAfter = await agent.get('/api/my/links');
    expect(linksAfter.status).toBe(200);
    expect(linksAfter.body.available_hosts).toEqual(['gpu-1', 'gpu-2']);

    // An admin token bound to a member_id gets BOTH admin and personal MCP tools
    const combinedToken = createApiToken(fresh.db, {
      name: 'admin-member-mcp',
      role: 'admin',
      scope: 'all',
      memberId: alice.id,
    }).token;
    const listRes = await request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${combinedToken}`)
      .send(makeRpc('tools/list'));
    expect(listRes.status).toBe(200);
    const names = (listRes.body.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toContain('admin_web_users_list');
    expect(names).toContain('task_run');
    expect(names).toContain('my_containers_list');
    expect(names).toContain('my_links');
    expect(names).toContain('reservation_create');
    expect(names).toContain('gpu_find_free');
  });

  it('supports gpu_find_free, mcp:* audit prefix filtering, scoped /api/my/maintenance, and pending counts in /api/operations', async () => {
    const fresh = freshDb();
    const { app, alice, aliceUser, viewerToken, operatorToken, adminToken } = seedFixture(fresh);

    // gpu_find_free returns gpu-1 A100 for alice (80 GB total, 1 GB used -> ~79 GB free)
    const found = await mcpCall(app, viewerToken, 'gpu_find_free', {
      min_free_gb: 40,
      model: 'A100',
      count: 1,
      window_minutes: 60,
    });
    expect(found.isError).toBe(false);
    expect(found.data.matched_host_count).toBe(1);
    expect(found.data.candidates[0]).toMatchObject({
      host: 'gpu-1',
      uuid: 'GPU-1111-AAAA',
      index: 0,
    });

    // If requiring 90 GiB free, no candidates match
    const none = await mcpCall(app, viewerToken, 'gpu_find_free', { min_free_gb: 90 });
    expect(none.isError).toBe(false);
    expect(none.data.total_candidates).toBe(0);

    // Audit prefix filter `mcp:*` returns MCP calls only
    const adminAgent = request.agent(app);
    await adminAgent.post('/api/auth/login').send({ username: 'admin', password: 'correcthorse' });
    const mcpAudit = await adminAgent.get('/api/system/audit?action=mcp:*');
    expect(mcpAudit.status).toBe(200);
    expect(mcpAudit.body.entries.length).toBeGreaterThanOrEqual(2);
    expect(mcpAudit.body.entries.every((e: { action: string }) => e.action.startsWith('mcp:'))).toBe(true);

    // Scoped maintenance windows: seed one on gpu-1 (alice's host) and one on gpu-2 (bob's host)
    const now = Date.now();
    insertSilence(
      fresh.db,
      'host',
      'gpu-1',
      'A100 驱动升级',
      new Date(now - 60_000).toISOString(),
      new Date(now + 3_600_000).toISOString(),
      'admin',
    );
    insertSilence(
      fresh.db,
      'host',
      'gpu-2',
      '4090 机箱清灰',
      new Date(now + 1_800_000).toISOString(),
      new Date(now + 7_200_000).toISOString(),
      'admin',
    );

    const aliceCookie = (app.locals.session as SessionManager).createCookie({
      logged_in: true,
      user_id: aliceUser.id,
      username: aliceUser.username,
      role: 'viewer',
      scope: 'self',
      member_id: alice.id,
      session_version: aliceUser.session_version,
      csrf_token: 'alice-csrf',
    });
    const aliceMaint = await request(app).get('/api/my/maintenance').set('Cookie', aliceCookie);
    expect(aliceMaint.status).toBe(200);
    expect(aliceMaint.body.windows).toHaveLength(1);
    expect(aliceMaint.body.windows[0]).toMatchObject({ scope: 'gpu-1', active: true, reason: 'A100 驱动升级' });

    // gpu-1 now in active maintenance -> gpu_find_free excludes it when window_minutes > 0
    const afterMaint = await mcpCall(app, operatorToken, 'gpu_find_free', { window_minutes: 60 });
    expect(afterMaint.data.total_candidates).toBe(0);

    // /api/operations includes pending link_requests_pending & container_claims_pending
    await mcpCall(app, viewerToken, 'link_request_submit', { host_name: 'gpu-2', username: 'alice_4090' });
    const ops = await adminAgent.get('/api/operations');
    expect(ops.status).toBe(200);
    expect(ops.body.summary.link_requests_pending).toBe(1);
    expect(ops.body.summary.container_claims_pending).toBe(0);

    // Sanity check admin token
    const adminRes = await mcpCall(app, adminToken, 'admin_link_requests_list', { status: 'pending' });
    expect(adminRes.data.total).toBe(1);
  });

  it('allows /api/my/tokens up to the caller role/scope and prevents privilege escalation', async () => {
    const fresh = freshDb();
    const { app, alice, aliceUser } = seedFixture(fresh);
    const adminMember = createMember(fresh.db, { displayName: 'Boss', email: 'boss@lab.edu', identity: 'teacher' });
    const adminUser = createWebUser(fresh.db, {
      username: 'boss',
      password: 'password123',
      role: 'admin',
      scope: 'all',
      memberId: adminMember.id,
    });
    const session = app.locals.session as SessionManager;
    const bossCookie = session.createCookie({
      logged_in: true,
      user_id: adminUser.id,
      username: adminUser.username,
      role: 'admin',
      scope: 'all',
      member_id: adminMember.id,
      session_version: adminUser.session_version,
      csrf_token: 'boss-csrf',
    });
    const aliceCookie = session.createCookie({
      logged_in: true,
      user_id: aliceUser.id,
      username: aliceUser.username,
      role: 'viewer',
      scope: 'self',
      member_id: alice.id,
      session_version: aliceUser.session_version,
      csrf_token: 'alice-csrf',
    });

    // Admin sees own ceiling and can create both admin/all and viewer/self tokens.
    const bossList0 = await request(app).get('/api/my/tokens').set('Cookie', bossCookie);
    expect(bossList0.status).toBe(200);
    expect(bossList0.body).toMatchObject({ max_role: 'admin', max_scope: 'all' });

    const bossAdminCreate = await request(app)
      .post('/api/my/tokens')
      .set({ Cookie: bossCookie, 'X-CSRF-Token': 'boss-csrf' })
      .send({ name: 'boss-admin-mcp', role: 'admin', scope: 'all' });
    expect(bossAdminCreate.status).toBe(201);
    expect(bossAdminCreate.body.record).toMatchObject({
      role: 'admin',
      scope: 'all',
      member_id: adminMember.id,
    });

    const bossDefaultCreate = await request(app)
      .post('/api/my/tokens')
      .set({ Cookie: bossCookie, 'X-CSRF-Token': 'boss-csrf' })
      .send({ name: 'boss-default-viewer' });
    expect(bossDefaultCreate.status).toBe(201);
    expect(bossDefaultCreate.body.record).toMatchObject({ role: 'viewer', scope: 'self' });

    const bossList1 = await request(app).get('/api/my/tokens').set('Cookie', bossCookie);
    expect(bossList1.body.tokens).toHaveLength(2);

    // The minted admin token can invoke admin-only MCP tools.
    const adminMcp = await mcpCall(app, bossAdminCreate.body.token, 'admin_link_requests_list', { status: 'pending' });
    expect(adminMcp.isError).toBe(false);

    // Admin can revoke their own admin token from /api/my/tokens.
    const bossDel = await request(app)
      .delete(`/api/my/tokens/${bossAdminCreate.body.record.id}`)
      .set({ Cookie: bossCookie, 'X-CSRF-Token': 'boss-csrf' });
    expect(bossDel.status).toBe(200);

    // Viewer cannot escalate role or scope, nor see/revoke an admin token bound to their memberId.
    const adminTokenOnAlice = createApiToken(fresh.db, {
      name: 'issued-by-admin',
      role: 'admin',
      scope: 'all',
      memberId: alice.id,
      actor: 'boss',
    });
    const aliceList = await request(app).get('/api/my/tokens').set('Cookie', aliceCookie);
    expect(aliceList.status).toBe(200);
    expect(aliceList.body).toMatchObject({ max_role: 'viewer', max_scope: 'self' });
    expect(aliceList.body.tokens.some((t: { id: number }) => t.id === adminTokenOnAlice.record.id)).toBe(false);

    const aliceEscalateRole = await request(app)
      .post('/api/my/tokens')
      .set({ Cookie: aliceCookie, 'X-CSRF-Token': 'alice-csrf' })
      .send({ name: 'bad', role: 'admin', scope: 'all' });
    expect(aliceEscalateRole.status).toBe(403);

    const aliceEscalateScope = await request(app)
      .post('/api/my/tokens')
      .set({ Cookie: aliceCookie, 'X-CSRF-Token': 'alice-csrf' })
      .send({ name: 'bad-scope', role: 'viewer', scope: 'all' });
    expect(aliceEscalateScope.status).toBe(400);

    const aliceDelAdmin = await request(app)
      .delete(`/api/my/tokens/${adminTokenOnAlice.record.id}`)
      .set({ Cookie: aliceCookie, 'X-CSRF-Token': 'alice-csrf' });
    expect(aliceDelAdmin.status).toBe(404);
  });
});
