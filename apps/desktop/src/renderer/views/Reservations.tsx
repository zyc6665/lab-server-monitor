import { useEffect, useState } from 'react';
import type { ReservationData } from '../api-types';
import { formatTime, postJson } from '../bridge';
import { Card, Pill } from '../components';
import { deviceKey, localInput, ReservationCalendar, UsageSummary, type CardOption } from './ReservationCalendar';
import { blocked } from './reservation-plan';

const QUICK_DURATIONS: Array<{ label: string; minutes: number }> = [
  { label: '30 分钟', minutes: 30 },
  { label: '1 小时', minutes: 60 },
  { label: '2 小时', minutes: 120 },
  { label: '4 小时', minutes: 240 },
  { label: '8 小时', minutes: 480 },
];

export function Reservations({ data, reload, cards, required = 1, now = data.now ?? Date.now(), pickedCard }: {
  data: ReservationData;
  reload(): void;
  cards?: CardOption[];
  required?: number;
  now?: number;
  pickedCard?: { key: string; seq: number } | null;
}) {
  const [cardKey, setCardKey] = useState('');
  const [start, setStart] = useState('');
  const [minutes, setMinutes] = useState(60);

  useEffect(() => {
    if (!pickedCard) return;
    setCardKey(pickedCard.key);
    setStart('');
    setMessage('已预选该 GPU，选择时长后即可提交预约。');
  }, [pickedCard]);
  const [memberId, setMemberId] = useState(0);
  const [limit, setLimit] = useState<number | null>(null);
  const [daily,setDaily] = useState<string>();
  const [weekly,setWeekly] = useState<string>();
  const [confirm, setConfirm] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const selected = cards?.find(option => deviceKey(option) === cardKey);
  const member = data.members?.find(entry => entry.member_id === memberId);
  const hours = (value?:number|null) => value == null ? '' : String(value/60);
  const toMinutes = (value:string | undefined) => value === undefined ? undefined : value === '' ? null : Math.round(Number(value)*60);
  const from = start ? new Date(start).getTime() : now;
  const overlap = selected && data.calendar && blocked(data.calendar,selected,from,from+minutes*60000);
  const queued = data.items.filter(slot => slot.status === 'queued').length;
  const count = cards ? `已用 ${data.items.length}/${data.quota} 个名额` : `${data.items.length} 条记录`;

  async function submit(body: { action: 'cancel'; id: number } | { action: 'quota'; member_id: number; quota: number;
    daily_minutes?: number|null; weekly_minutes?: number|null }
    | { action: 'reserve'; host: string; uuid: string; starts_at?: number; minutes: number }) {
    setBusy(true);
    setMessage('');
    try {
      const result = await postJson<ReservationData>(cards ? '/api/my/reservations' : '/api/operations/reservations', body);
      if (body.action === 'reserve') {
        setMessage(result.items.at(-1)?.status === 'queued' ? '时段重叠，已加入候补。' : '已登记预约，请在开始前核对实时占用。');
        setStart('');
      } else if (body.action === 'quota') {
        setLimit(null);
        setDaily(undefined);
        setWeekly(undefined);
        setMessage('上限已更新，原有预约继续有效。');
      } else setMessage('已取消预约。');
      reload();
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : '提交失败，请刷新后重试。');
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  }

  return <Card className="booking-card" title={cards ? '我的 GPU 预约' : 'GPU 预约管理'} hint={`${count} · 候补 ${queued} 条 · 仅协调使用时间，不锁卡，不干预作业`}>
    {data.conflicts?.map(item=><div className="booking-warning" key={deviceKey(item)}>{item.host} · GPU {item.gpu_index} 已进入他人预约时段，仍观测到你的作业，请协调使用。</div>)}
    {data.calendar && <ReservationCalendar data={data} now={now} cards={cards} minutes={minutes} required={required}
      onChoose={(card,time)=>{setCardKey(deviceKey(card));setStart(time===now?'':localInput(time));setMessage('');}}/>}
    {cards ? <form className="gpu-rules reservation-controls" onSubmit={event => {
      event.preventDefault();
      if (selected) void submit({ action: 'reserve', host: selected.host, uuid: selected.uuid,
        starts_at: start ? new Date(start).getTime() : undefined, minutes });
    }}>
      <label>设备<select value={selected ? cardKey : ''} onChange={event => setCardKey(event.target.value)} required>
        <option value="">{cards.length ? '选择 GPU' : '暂无符合筛选的卡'}</option>
        {cards.map(option => <option key={deviceKey(option)} value={deviceKey(option)}>{option.label}</option>)}
      </select></label>
      <label>开始<input type="datetime-local" value={start} onChange={event => setStart(event.target.value)} /></label>
      <label>分钟<input type="number" min={15} max={480} required value={minutes || ''} onChange={event => setMinutes(Number(event.target.value))} /></label>
      <button type="submit" className="btn-primary" disabled={busy || !selected || data.items.length >= (data.quota ?? 0)}>提交预约</button>
      <div className="quick-duration-bar" role="group" aria-label="快捷预约时长">
        <span className="mcp-caps-label">快捷时长</span>
        {QUICK_DURATIONS.map((preset) => (
          <button
            key={preset.minutes}
            type="button"
            className={`mcp-filter-chip${minutes === preset.minutes ? ' is-active' : ''}`}
            onClick={() => setMinutes(preset.minutes)}
          >
            {preset.label}
          </button>
        ))}
      </div>
      {overlap && <small className="booking-warning">所选时段已有安排。与他人预约重叠时进入候补，维护或本人重复时段无法提交。</small>}
      <small>留空立即开始，可提前 7 天，时长 15–480 分钟。逐卡提交，推荐仅表示日历可约，实际空闲和额度以使用前核对为准。</small>
    </form> : <form className="gpu-rules reservation-controls" onSubmit={event => {
      event.preventDefault();
      if (member) void submit({ action: 'quota', member_id: member.member_id, quota: limit ?? member.quota,
        daily_minutes: toMinutes(daily), weekly_minutes: toMinutes(weekly) });
    }}>
      <label>成员<select value={member?.member_id ?? 0} onChange={event => { setMemberId(Number(event.target.value)); setLimit(null); setDaily(undefined);setWeekly(undefined); }}>
        <option value={0}>选择成员</option>
        {data.members?.map(entry => <option key={entry.member_id} value={entry.member_id}>{entry.display_name} · #{entry.member_id} · 上限 {entry.quota}</option>)}
      </select></label>
      <label>预约上限<select value={limit ?? member?.quota ?? 2} disabled={!member} onChange={event => setLimit(Number(event.target.value))}>
        {Array.from({length: 9}, (_, index) => <option key={index} value={index}>{index} 条</option>)}
      </select></label>
      {data.calendar && <>
        <label>每日 GPU 小时<input type="number" min="0" step="0.25" placeholder="不限" disabled={!member}
          value={daily ?? hours(member?.daily_minutes)} onChange={e=>setDaily(e.target.value)}/></label>
        <label>每周 GPU 小时<input type="number" min="0" step="0.25" placeholder="不限" disabled={!member}
          value={weekly ?? hours(member?.weekly_minutes)} onChange={e=>setWeekly(e.target.value)}/></label>
      </>}
      <button type="submit" className="btn-secondary" disabled={busy || !member || (limit == null && daily===undefined && weekly===undefined)}>修改上限</button>
      <small>含候补。设为 0 暂停新增，已有预约保持有效。{data.calendar && '小时额度留空表示不限，每周一重置。选择成员查看个人统计。'}</small>
    </form>}
    {message && <div role="status" className="gpu-rules">{message}</div>}
    <UsageSummary limits={member ?? data} zone={data.timezone}/>
    {data.items.map(slot => <div className="reservation-row" key={slot.id}>
      <Pill text={slot.status === 'inactive' ? '绑定失效' : slot.status === 'maintenance' ? '维护冲突' : slot.status === 'queued' ? `候补 · 前方 ${slot.ahead} 条` : '已登记'}
        tone={slot.status === 'confirmed' ? 'ok' : 'warn'} />
      <strong>{slot.display_name && `${slot.display_name} · `}{slot.host} / GPU {slot.gpu_index}</strong>
      {slot.conflict && <Pill text="占用冲突 · 存在其他作业" tone="warn"/>}
      {slot.status === 'confirmed' && slot.starts_at <= now && slot.conflict === null && <span>作业占用未知</span>}
      <span>{formatTime(new Date(slot.starts_at).toISOString())} 至 {formatTime(new Date(slot.ends_at).toISOString())}</span>
      {confirm === slot.id ? <div><button className="btn-link" disabled={busy} onClick={() => void submit({ action: 'cancel', id: slot.id })}>确认取消</button>
        <button className="btn-link" disabled={busy} onClick={() => setConfirm(null)}>保留</button></div>
        : <button type="button" className="btn-link" disabled={busy} onClick={() => setConfirm(slot.id)}>取消预约</button>}
    </div>)}
  </Card>;
}
