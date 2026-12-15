import { useState } from 'react';
import { CalendarDays, Clock3 } from 'lucide-react';
import type { CalendarBlock, ReservationData, ReservationLimits } from '../api-types';
import { formatNumber } from '../bridge';
import { availableGroup } from './reservation-plan';
import './reservation-calendar.css';

const names = {busy:'已预约',mine:'我的预约',queued:'候补',maintenance:'维护'};
const clock = (t:number) => new Date(t).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
const date = (t:number) => new Date(t).toLocaleDateString('zh-CN',{month:'numeric',day:'numeric'});
export const deviceKey = (item:{host:string;uuid:string}) => JSON.stringify([item.host,item.uuid]);
export type CardOption = {host:string;uuid:string;label:string;gpu_index?:number};

export function localInput(t:number) {
  const stamp = new Date(t);
  return new Date(t-stamp.getTimezoneOffset()*60000).toISOString().slice(0,16);
}

export function UsageSummary({limits,zone}: {limits:ReservationLimits;zone?:string}) {
  const usage = limits.usage;
  if (!usage) return null;
  const hours = (ms:number) => formatNumber(ms/3600000,2);
  const budget = (used:number,cap?:number|null) => formatNumber(used/60,2)+' / '+(cap==null?'不限':formatNumber(cap/60,2));
  return <div className="booking-usage">
    <div className="booking-numbers">
      <span>预约已过时长<b>{hours(usage.reserved_ms)} h</b></span>
      <span>观测使用<b>{hours(usage.used_ms)} h</b></span>
      <span>观测覆盖<b>{usage.reserved_ms ? formatNumber(100*usage.observed_ms/usage.reserved_ms,1)+'%' : '—'}</b></span>
      <span>已使用 / 已结束<b>{usage.used} / {usage.completed}</b></span>
    </div>
    <p>近 30 天 · 未观测使用 {usage.unused} 次 · 覆盖不足 {usage.unknown} 次 · 已取消 {usage.cancelled} 次</p>
    {limits.day_used != null && <p>预约额度（GPU 小时） · 今日 {budget(limits.day_used,limits.daily_minutes)} · 本周 {budget(limits.week_used ?? 0,limits.weekly_minutes)} · {zone}</p>}
  </div>;
}

function overlaps(block:CalendarBlock,start:number,end:number) {
  return block.starts_at < end && start < block.ends_at;
}

export function ReservationCalendar({data,now,cards,minutes,required,onChoose}:{
  data:ReservationData; now:number; cards?:CardOption[]; minutes:number; required:number;
  onChoose(card:CardOption,start:number):void;
}) {
  const [filter,setFilter] = useState('');
  const [focus,setFocus] = useState<{key:string;day:number} | null>(null);
  const calendar = data.calendar ?? [];
  const devices = new Map((data.devices ?? []).map(item=>[deviceKey(item),item]));
  for (const block of calendar) {
    if (!block.uuid || block.gpu_index == null) continue;
    const item = {host:block.host,uuid:block.uuid,gpu_index:block.gpu_index,name:''};
    if (!devices.has(deviceKey(item))) devices.set(deviceKey(item),item);
  }
  const all = [...devices.values()].sort((a,b)=>a.host.localeCompare(b.host) || a.gpu_index-b.gpu_index);
  const hosts = [...new Set(all.map(item=>item.host))];
  const host = hosts.includes(filter) ? filter : '';
  const rows = all.filter(item=>!host || item.host===host);
  const midnight = new Date(now);
  midnight.setHours(0,0,0,0);
  const days = Array.from({length:8},(_,index)=>{
    const start = new Date(midnight);
    start.setDate(start.getDate()+index);
    return start.getTime();
  });
  const range = days.slice(0,-1);
  const options = cards?.filter(card=>!host || card.host === host);
  const group = options && availableGroup(options,calendar,now,required,minutes);
  const selected = rows.find(item=>deviceKey(item)===focus?.key);
  const day = focus && range.includes(focus.day) ? focus.day : days[0];
  const end = days[days.indexOf(day)+1];
  const blocksFor = (item:typeof all[number]) => calendar.filter(block => block.host === item.host
    && (block.uuid === null || block.uuid === item.uuid)).sort((a,b)=>a.starts_at-b.starts_at);
  const details = selected ? blocksFor(selected).filter(b=>overlaps(b,day,end)) : [];
  const candidate = selected && options?.find(card=>deviceKey(card)===deviceKey(selected));
  const single = candidate && availableGroup([candidate],calendar,Math.max(now,day),1,minutes);
  return <section className="booking-calendar" aria-label="七天预约日历">
    <div className="booking-top">
      <strong><CalendarDays size={17}/>七天预约日历</strong>
      <select aria-label="筛选预约主机" value={host} onChange={e=>{setFilter(e.target.value);setFocus(null);}}>
        <option value="">全部主机</option>
        {hosts.map(name=><option key={name} value={name}>{name}</option>)}
      </select>
      <div className="booking-legend">{Object.entries(names).filter(([kind])=>kind!=='mine'||cards).map(([kind,text])=>
        <span key={kind}><i data-kind={kind}/>{text}</span>)}</div>
    </div>
    {rows.length ? <div className="booking-scroll">
      <div className="booking-grid">
        <span className="booking-axis">本机时间</span>
        {range.map((start,i)=><span className="booking-axis" key={start}>{i===0?'今天':new Date(start).toLocaleDateString('zh-CN',{weekday:'short'})} {date(start)}</span>)}
        {rows.map(item=>{
          const key = deviceKey(item);
          const blocks = blocksFor(item);
          return <div className="booking-grid-row" key={key}>
            <span title={item.host+' · '+item.name}><b>{item.host}</b> GPU {item.gpu_index}</span>
            {range.map((start,i)=>{
              const until = days[i+1];
              const visible = blocks.filter(b=>overlaps(b,start,until));
              const title = item.host+' GPU '+item.gpu_index+' · '+date(start)+' · '+(visible.map(b=>
                names[b.kind]+' '+clock(Math.max(start,b.starts_at))+'–'+(b.ends_at>=until?'24:00':clock(b.ends_at))).join('，')||'无预约');
              return <button type="button" key={start} aria-label={title} title={title}
                aria-pressed={selected===item && day===start} onClick={()=>setFocus({key,day:start})}>
                {visible.map((block,j)=>{
                  const from = Math.max(start,block.starts_at), to = Math.min(until,block.ends_at);
                  return <i key={j} data-kind={block.kind} style={{left:100*(from-start)/(until-start)+'%',width:100*(to-from)/(until-start)+'%'}}/>;
                })}
                {!i && <em style={{left:100*(now-start)/(until-start)+'%'}}/>}
              </button>;
            })}
          </div>;
        })}
      </div>
    </div>:<p>暂无可展示的设备</p>}
    {selected ? <div className="booking-pick"><b>{selected.host} GPU {selected.gpu_index} · {date(day)}</b>
      {details.length ? details.map((b,i)=><span key={i}>{names[b.kind]} {clock(Math.max(b.starts_at,day))}–{b.ends_at>=end?'24:00':clock(b.ends_at)}</span>) : '无预约'}
      {single && single.start<end && <button type="button" className="btn-link" onClick={()=>onChoose(single.cards[0],single.start)}>
        填入 {single.start===now?'现在':clock(single.start)}</button>}
    </div> : <p>每格代表当天 0–24 时，竖线代表当前时间。点击色块查看时段。</p>}
    {cards && <div className="booking-suggest">
      <Clock3 size={16}/><strong>最早可约</strong>
      {group ? <><b>{group.start===now?'现在':date(group.start)+' '+clock(group.start)}</b>
        <span>{group.cards[0].host} · {required} 张 · {minutes} 分钟</span>
        {group.cards.map(card=><button type="button" className="btn-link" key={deviceKey(card)} onClick={()=>onChoose(card,group.start)}>
          填入 GPU {card.gpu_index}</button>)}</> : '当前筛选下没有满足时长的同机组合'}
    </div>}
  </section>;
}
