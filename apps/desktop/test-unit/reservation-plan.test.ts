import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReservationData } from '../src/renderer/api-types';
import { Reservations } from '../src/renderer/views/Reservations';
import { availableGroup, ReservationWatch, blocked } from '../src/renderer/views/reservation-plan';
const min = 60000;
const now = Date.UTC(2026,11,16,2);
const slot = {id:3,host:'lab',uuid:'one',gpu_index:0,status:'confirmed' as const,ahead:0,starts_at:now,ends_at:now+60*min};
const devices = ['one','two','three'].map((uuid,gpu_index)=>({host:'lab',uuid,gpu_index,name:'A100'}));
const busy = {host:'lab',uuid:'one',gpu_index:0,kind:'busy' as const,starts_at:now+15*min,ends_at:now+45*min};
const data: ReservationData = {quota:3,devices,items:[slot],calendar:[busy],now};
it('finds the first shared same-host window including maintenance, duration and adjacent boundaries', () => {
  const blocks = [busy,{...busy,uuid:'two',starts_at:now,ends_at:now+30*min},
    {...busy,uuid:null,gpu_index:null,kind:'maintenance' as const,starts_at:now+50*min,ends_at:now+75*min}];
  expect(blocked(blocks,devices[0],now,now+15*min)).toBe(false);
  expect(blocked(blocks,devices[0],now,now+16*min)).toBe(true);
  expect(availableGroup(devices,blocks,now,2,20)).toMatchObject({start:now+30*min,cards:[devices[1],devices[2]]});
  expect(availableGroup(devices,blocks,now,2,30)?.start).toBe(now+75*min);
  expect(availableGroup([devices[0],{...devices[1],host:'other'}],[],now,2,30)).toBeNull();
  expect(availableGroup(devices,[{...busy,uuid:null,starts_at:now,ends_at:now+8*86400000}],now,1,30)).toBeNull();
});
it('announces promotion, expiry thresholds and conflicts once and skips stale or quiet observations', () => {
  const watch = new ReservationWatch();
  expect(watch.observe({...data,items:[{...slot,status:'queued'}]},now,false)).toEqual([]);
  expect(watch.observe(data,now+min,true)).toEqual([]);
  expect(watch.observe(data,now+2*min,false)).toMatchObject([{kind:'promoted'}]);
  expect(watch.observe(data,now+3*min,false)).toEqual([]);
  expect(watch.observe(data,now+30*min,false)).toMatchObject([{kind:'expiry30'}]);
  expect(watch.observe(data,now+40*min,false)).toEqual([]);
  expect(watch.observe(data,now+50*min,false)).toMatchObject([{kind:'expiry10'}]);
  expect(watch.observe({...data,items:[{...slot,conflict:true}]},now+51*min,false)).toMatchObject([{kind:'conflict'}]);
  expect(watch.observe(data,now+60*min,false)).toEqual([]);
  const other = {...data,items:[],conflicts:[devices[1]]};
  expect(watch.observe(other,now,false)).toMatchObject([{kind:'conflict'}]);
  expect(watch.observe(other,now,false)).toEqual([]);
});
it('never emits a 30-minute notice for a 15-minute booking or two thresholds on resume', () => {
  const watch = new ReservationWatch();
  expect(watch.observe({...data,items:[{...slot,ends_at:now+15*min}]},now,false)).toEqual([]);
  expect(new ReservationWatch().observe(data,now+54*min,false)).toMatchObject([{kind:'expiry10'}]);
});
it('does not repeat an existing conflict or deadline when the client clock briefly lags the last snapshot', () => {
  const watch = new ReservationWatch();
  const conflict = {...data,items:[{...slot,conflict:true}]};
  expect(watch.observe(conflict,now,false)).toHaveLength(1);
  watch.observe(conflict,now-500,false);
  expect(watch.observe(conflict,now+500,false)).toEqual([]);
  expect(watch.observe(conflict,now+30*min,false)).toHaveLength(1);
  watch.observe(conflict,now+30*min-500,false);
  expect(watch.observe(conflict,now+30*min+500,false)).toEqual([]);
});
it('renders a seven-day timeline, warnings and usage, with backwards compatibility for v17', () => {
  const render = (payload:ReservationData) => renderToStaticMarkup(createElement(Reservations,{
    data:payload,cards:devices.map(g=>({...g,label:g.uuid})),reload:()=>{},now,
  }));
  const html = render({...data,items:[{...slot,conflict:true}],usage:{
    reserved_ms:3600000,used_ms:1800000,observed_ms:3000000,completed:1,used:1,unused:0,cancelled:0,unknown:0}});
  expect(html).toContain('七天预约日历');
  expect(html).toContain('占用冲突');
  expect(html).toContain('观测使用');
  expect(render({quota:2,items:[]})).not.toContain('七天预约日历');
});
