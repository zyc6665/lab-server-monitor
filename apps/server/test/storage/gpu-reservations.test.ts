import { afterEach, expect, it } from 'vitest';
import { freshDb, cleanupStorageTests } from '../storage-helpers';
import type { AppConfig } from '../../src/config/config';
import { createMember, linkAccountToMember } from '../../src/storage/members';
import { saveHostUserSnapshot } from '../../src/storage/users';
import { insertSilence } from '../../src/storage/alerts';
import { changeReservation, reservations } from '../../src/storage/gpu-reservations';
import { LiveWindow, type LiveFrame } from '../../src/runtime/telemetry';
import { LiveStats } from '../../src/runtime/live-stats';
import { migrateLegacy } from '../../src/storage/migrate';
import { migrateWithBackup } from '../../src/runtime/first-run';
import { openDatabase } from '../../src/storage/db';
import { createBinding } from '../../src/storage/container-bindings';
import { getOwnershipIndex } from '../../src/runtime/job-owner';

afterEach(cleanupStorageTests);
const now = Date.parse('2026-12-13T23:30:00+08:00');
const min = 60000;
const config = { servers: [{ name: 'alpha', group: 'lab' }, { name: 'beta', group: 'other' }] } as AppConfig;
const slot = { action: 'reserve', host: 'alpha', uuid: 'one', minutes: 60 };
function frame(at: number, users: string[] = []): LiveFrame {
  return { sampled_at: at, interval_ms: 1000, cpu: 3, memory: 14, source: 'nvml', quality: 'ok',
    jobs_sampled_at: at, jobs_quality: 'ok',
    jobs: users.map((user,pid) => ({ pid: pid+1, user, uuid: 'one', used_mb: 100 })),
    gpus: ['one','two'].map((uuid,index) => ({ index, uuid, name: 'A100', temperature: 45, used_mb: 100, total_mb: 81920, util: 1 })) };
}
function setup() {
  const { db } = freshDb();
  const live = new LiveWindow();
  const ids = ['alice','bob'].map(username => {
    const member = createMember(db, { displayName: username });
    linkAccountToMember(db, 'alpha', username, member.id, 'admin');
    return member.id;
  });
  saveHostUserSnapshot(db, 'alpha', ['alice','bob'].map((username,index) => ({
    username, uid: 1000+index, gid: 1000, in_docker: false, home_exists: true, home_owner: username, data_supported: false,
  })));
  live.append('alpha', frame(now,['bob']), now);
  live.append('beta', frame(now), now);
  const change = (id: number | null, body: Record<string,unknown>, at = now) => changeReservation(db, config, id, body, live, at);
  const get = (id: number | null, at = now) => reservations(db, config, id, at, live);
  return { db, live, a: ids[0], b: ids[1], change, get };
}
it('exposes only anonymous time blocks on linked hosts and warns both sides without leaking identities', () => {
  const {change,get,a,b,live,db} = setup();
  change(a,slot);
  insertSilence(db,'group','lab','secret',new Date(now+2*60*min),new Date(now+3*60*min),null);
  expect(get(a).items[0].conflict).toBe(true);
  const other = get(b);
  expect(other.items).toEqual([]);
  expect(other.calendar).toHaveLength(2);
  expect(other.calendar[0]).toEqual({host:'alpha',uuid:'one',gpu_index:0,starts_at:now,ends_at:now+60*min,kind:'busy'});
  expect(other.conflicts).toEqual([{host:'alpha',gpu_index:0,uuid:'one'}]);
  expect(JSON.stringify(other)).not.toMatch(/alice|beta|secret|display_name|member_id|pid/);
  expect(get(null).devices).toHaveLength(4);
  expect(get(a,now+6000).items[0].conflict).toBeNull();
  live.append('alpha',{...frame(now+7000), jobs_quality:'error'},now+7000);
  expect(get(b,now+7000).conflicts).toEqual([]);
  db.exec("DELETE FROM host_user_snapshot WHERE username='bob'");
  expect(get(b).calendar).toEqual([]);
  expect(get(b).devices).toEqual([]);
});
it('splits quota charges at local midnight and Monday, counts waiting and rejects invalid limits atomically', () => {
  const {change,get,a,b} = setup();
  const quota = {action:'quota',member_id:b,quota:5,daily_minutes:45,weekly_minutes:60};
  change(null,quota);
  expect(()=>change(null,{...quota,daily_minutes:-1})).toThrow();
  change(a,slot);
  expect(change(b,slot).items[0].status).toBe('queued');
  expect(get(b)).toMatchObject({daily_minutes:45,weekly_minutes:60,day_used:30,week_used:30});
  change(b,{...slot,uuid:'two',minutes:15,starts_at:now+60*min});
  expect(()=>change(b,{...slot,uuid:'two',minutes:15,starts_at:now+75*min})).toThrow(/每日/);
  // Tuesday has its own daily budget but shares Monday's week.
  expect(()=>change(b,{...slot,minutes:16,starts_at:now+2880*min})).toThrow(/每周/);
  expect(get(b).items).toHaveLength(2);
  change(null,{action:'quota',member_id:b,quota:6});
  expect(get(b).daily_minutes).toBe(45);
});
it('releases unused time on cancellation, preserves elapsed time, and never bills a member for waiting after promotion', () => {
  const {change,get,a,b} = setup();
  const first = change(a,slot).items[0];
  change(b,slot);
  change(a,{action:'cancel',id:first.id},now+10*min);
  expect(get(a,now+10*min)).toMatchObject({day_used:10,usage:{cancelled:1,reserved_ms:10*min}});
  expect(get(b,now+10*min).items[0]).toMatchObject({status:'confirmed',available_from:now+10*min});
  expect(get(b,now+61*min).usage).toMatchObject({reserved_ms:50*min,completed:1,unknown:1,unused:0});
  expect(get(b,now+31*86400000).usage.completed).toBe(0);
});
it('reconciles a waiting slot when the prior owner loses their host binding, even without a cancellation', () => {
  const {db,change,get,a,b} = setup();
  change(a,slot);
  change(b,slot);
  db.exec("DELETE FROM host_user_snapshot WHERE username='alice'");
  const promoted = now+10*min;
  expect(get(b,promoted)).toMatchObject({day_used:20,items:[{status:'confirmed',available_from:promoted}]});
  const stats = new LiveStats(db);
  stats.flush(promoted);
  stats.flush(promoted+min);
  expect(get(b,promoted+min).items[0].available_from).toBe(promoted);
  expect(get(b,now+61*min).usage).toMatchObject({reserved_ms:50*min,completed:1,unknown:1});
});
it('counts one GPU interval across two PIDs, omits sampling outages, and records an observed booking once', () => {
  const {db,change,get,live,a} = setup();
  const stats = new LiveStats(db);
  change(a,slot);
  for (const t of [0,10000,20000,30000,40000,90000]) {
    const point = frame(now+t,['alice','alice']);
    if (t===20000) point.jobs_quality='error';
    stats.observe(live.append('alpha',point,now+t),2);
  }
  stats.flush(now+91000);
  stats.flush(now+92000);
  expect(get(a,now+61*min).usage).toMatchObject({observed_ms:20000,used_ms:20000,used:1,unknown:0});
  expect(get(null,now+61*min).members?.find(m=>m.member_id===a)?.usage.used).toBe(1);
});
it('migrates v18 in place and retains old bookings and count limits on repeat migration', () => {
  const {db,a,change,get} = setup();
  change(a,slot);
  change(null,{action:'quota',member_id:a,quota:5});
  for (const column of ['available_from','cancelled_at','observed_ms','used_ms']) db.exec('ALTER TABLE gpu_reservations DROP COLUMN '+column);
  for (const column of ['daily_minutes','weekly_minutes']) db.exec('ALTER TABLE gpu_quotas DROP COLUMN '+column);
  db.pragma('user_version = 18');
  expect(migrateLegacy(db).userVersion).toBe(21);
  expect(migrateLegacy(db).addedColumns).toEqual([]);
  expect(get(a)).toMatchObject({quota:5,daily_minutes:null,weekly_minutes:null,items:[{status:'confirmed'}]});
});
it('backs up the previous v18 database and does not expose a cancelled reservation after an upgrade',async()=>{
  const {db,a,change,get}=setup();
  const item=change(a,slot).items[0];
  for (const column of ['available_from','cancelled_at','observed_ms','used_ms']) db.exec('ALTER TABLE gpu_reservations DROP COLUMN '+column);
  for (const column of ['daily_minutes','weekly_minutes']) db.exec('ALTER TABLE gpu_quotas DROP COLUMN '+column);
  db.pragma('user_version = 18');
  const result=await migrateWithBackup(db.name,db);
  expect(result.userVersion).toBe(21);
  change(a,{action:'cancel',id:item.id});
  expect(get(a).items).toEqual([]);
  const old=openDatabase(result.backupPath!);
  try {
    expect(old.pragma('user_version',{simple:true})).toBe(18);
    expect(old.pragma('quick_check',{simple:true})).toBe('ok');
    expect(old.prepare('SELECT COUNT(*) FROM gpu_reservations').pluck().get()).toBe(1);
  } finally {old.close();}
});
it('does not mark a reservation unused with missing samples; counts fully observed empty windows once',()=>{
  const {db,change,get,live,a}=setup();
  change(a,{...slot,minutes:15});
  const stats = new LiveStats(db);
  for(let t=0;t<=15*min;t+=15000){
    stats.observe(live.append('alpha',frame(now+t),now+t),2);
    if(t%30000===0) stats.flush(now+t);
  }
  expect(get(a,now+16*min).usage).toMatchObject({observed_ms:15*min,used_ms:0,unused:1,completed:1});
});
it('counts a root container job as the bound member usage on a reservation',()=>{
  const {db,change,get,live,a}=setup();
  // Create a container binding on host alpha for the account of member a.
  const link = db.prepare(
    `SELECT id FROM server_account_links WHERE host_name='alpha' AND username=?`).get('alice') as {id:number};
  createBinding(db, { hostName: 'alpha', hostInstance: 'inst-a', containerId: 'd'.repeat(64), kind: 'exclusive', linkId: link.id });
  change(a,{...slot,minutes:15});
  const stats = new LiveStats(db, getOwnershipIndex(db));
  const containerFrame = (at:number): LiveFrame => ({ ...frame(at), instance: 'inst-a',
    jobs: [{ pid: 9, user: 'root', uuid: 'one', used_mb: 100, container_id: 'd'.repeat(64), container_state: 'docker' }] });
  for(let t=0;t<=15*min;t+=15000){
    stats.observe(live.append('alpha',containerFrame(now+t),now+t),2);
    if(t%30000===0) stats.flush(now+t);
  }
  expect(get(a,now+16*min).usage).toMatchObject({observed_ms:15*min,used_ms:15*min,used:1,completed:1});
});
it('only raises a named conflict for a verified other owner, not shared or unclaimed',()=>{
  const {db,live,change,get,a,b}=setup();
  const third = createMember(db,{displayName:'carol'});
  linkAccountToMember(db,'alpha','carol',third.id,'admin');
  saveHostUserSnapshot(db,'alpha',['alice','bob','carol'].map((username,index)=>({
    username, uid: 2000+index, gid: 1000, in_docker: false, home_exists: true, home_owner: username, data_supported: false,
  })));
  // Member b owns a container running on the card.
  const bobLink = db.prepare(`SELECT id FROM server_account_links WHERE host_name='alpha' AND username='bob'`).get() as {id:number};
  createBinding(db, { hostName: 'alpha', hostInstance: 'inst-a', containerId: 'e'.repeat(64), kind: 'exclusive', linkId: bobLink.id });
  // The third member's native account is running as the "other owner".
  saveHostUserSnapshot(db,'alpha',['alice','bob','carol'].map((username,index)=>({
    username, uid: 2000+index, gid: 1000, in_docker: false, home_exists: true, home_owner: username, data_supported: false,
  })));

  change(a,slot);
  const at = now + 5000;
  // Card has: bob's container (verified other owner) + an unbound root container (unclaimed).
  live.append('alpha',{...frame(at), instance:'inst-a',
    jobs:[
      { pid: 1, user:'root', uuid:'one', used_mb:100, container_id:'e'.repeat(64), container_state:'docker' },
      { pid: 2, user:'root', uuid:'one', used_mb:100, container_id:'f'.repeat(64), container_state:'docker' },
    ]}, at);

  // a's reservation is genuinely occupied by a verified other member (b).
  expect(get(a, at).items[0].conflict).toBe(true);
  // b is the verified owner -> the conflict warning points at b, never carol.
  expect(get(b, at).conflicts).toEqual([{host:'alpha',uuid:'one',gpu_index:0}]);
  // A third member with no verified job never appears in anyone's conflicts.
  expect(get(third.id, at).conflicts).toEqual([]);
});
