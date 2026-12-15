/** Command palette: search pages, hosts and a few shell actions from anywhere. */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight, LogOut, Search, Server, Settings2, SunMoon, type LucideIcon,
} from 'lucide-react';
import type { HostsResponse } from './api-types';
import type { Identity } from '../shared/types';
import { usePolled } from './usePoll';
import type { NavGroup, Screen } from './nav';
import { screenIcons } from './Navigation';

type EntryKind = 'page' | 'host' | 'action';

interface SearchEntry {
  id: string;
  kind: EntryKind;
  label: string;
  hint: string;
  icon: LucideIcon;
  screen?: Screen;
  run?: () => void;
}

const KIND_LABEL: Record<EntryKind, string> = {
  page: '页面',
  host: '主机',
  action: '操作',
};

function matches(value: string, query: string): boolean {
  return value.toLocaleLowerCase().includes(query);
}

/** Build the searchable index for the current identity and its host list. */
export function searchEntries(
  groups: NavGroup[],
  hosts: HostsResponse['hosts'],
  actions: { id: string; label: string; hint: string; icon: LucideIcon; run: () => void }[],
): SearchEntry[] {
  const pages: SearchEntry[] = groups.flatMap(group => group.items.map(item => ({
    id: `page:${item.id}`,
    kind: 'page' as const,
    label: item.label,
    hint: group.section ? `${group.section} · ${group.label}` : group.label,
    icon: screenIcons[item.id],
    screen: item.id,
  })));
  const hostEntries: SearchEntry[] = hosts.map(host => ({
    id: `host:${host.name}`,
    kind: 'host',
    label: host.name,
    hint: [host.host, host.group, host.owner].filter(Boolean).join(' · ') || (host.online ? '在线' : '离线'),
    icon: Server,
  }));
  const actionEntries: SearchEntry[] = actions.map(action => ({
    id: `action:${action.id}`,
    kind: 'action',
    label: action.label,
    hint: action.hint,
    icon: action.icon,
    run: action.run,
  }));
  return [...pages, ...hostEntries, ...actionEntries];
}

/** Keep entries whose label or hint contains the query. */
export function filterEntries(entries: SearchEntry[], query: string): SearchEntry[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return entries;
  return entries.filter(entry => matches(entry.label, needle) || matches(entry.hint, needle));
}

export function GlobalSearch(props: {
  open: boolean;
  identity: Identity;
  groups: NavGroup[];
  onClose(): void;
  onNavigate(screen: Screen): void;
  onOpenHost(name: string): void;
  onSettings(): void;
  onToggleTheme(): void;
  onLogout(): void;
}): React.JSX.Element | null {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const member = props.identity.view_mode === 'user' || props.identity.scope === 'self';
  const hosts = usePolled<HostsResponse>(member ? '/api/my/hosts' : '/api/overview', 30_000, props.open);

  const entries = useMemo(() => searchEntries(
    props.groups,
    hosts.data?.hosts ?? [],
    [
      { id: 'settings', label: '打开客户端设置', hint: '服务器、证书与客户端选项', icon: Settings2, run: props.onSettings },
      { id: 'theme', label: '切换深浅色模式', hint: '客户端外观', icon: SunMoon, run: props.onToggleTheme },
      { id: 'logout', label: '退出登录', hint: '返回欢迎页', icon: LogOut, run: props.onLogout },
    ],
  ), [props.groups, hosts.data?.hosts, props.onSettings, props.onToggleTheme, props.onLogout]);

  const results = useMemo(() => filterEntries(entries, query).slice(0, 26), [entries, query]);

  useEffect(() => {
    if (!props.open) return;
    setQuery('');
    setActive(0);
    const timer = setTimeout(() => inputRef.current?.focus(), 30);
    return () => clearTimeout(timer);
  }, [props.open]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    node?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  if (!props.open) return null;

  function choose(entry: SearchEntry | undefined): void {
    if (!entry) return;
    props.onClose();
    if (entry.run) entry.run();
    else if (entry.kind === 'host') props.onOpenHost(entry.label);
    else if (entry.screen) props.onNavigate(entry.screen);
  }

  function onKeyDown(event: React.KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      props.onClose();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive(value => Math.min(results.length - 1, value + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive(value => Math.max(0, value - 1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(results[active]);
    }
  }

  let lastKind: EntryKind | null = null;
  return (
    <div className="ll-search-layer" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget) props.onClose();
    }}>
      <section className="ll-search" role="dialog" aria-modal="true" aria-label="全局搜索">
        <div className="ll-search-field">
          <Search size={18} strokeWidth={2} aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="搜索页面、主机或操作"
            aria-label="搜索页面、主机或操作"
            aria-controls="ll-search-results"
            aria-activedescendant={results[active] ? `ll-search-${results[active].id}` : undefined}
            autoComplete="off"
            spellCheck={false}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="ll-search-results" id="ll-search-results" role="listbox" ref={listRef}>
          {results.length === 0 ? (
            <div className="ll-search-empty">
              <Search size={22} strokeWidth={1.6} />
              <strong>没有匹配的结果</strong>
              <span>试试主机名、页面名称或“设置”</span>
            </div>
          ) : results.map((entry, index) => {
            const Icon = entry.icon;
            const heading = entry.kind !== lastKind ? KIND_LABEL[entry.kind] : null;
            lastKind = entry.kind;
            return (
              <div key={entry.id}>
                {heading ? <div className="ll-search-group">{heading}</div> : null}
                <button
                  type="button"
                  id={`ll-search-${entry.id}`}
                  data-index={index}
                  className={`ll-search-row${index === active ? ' is-active' : ''}`}
                  role="option"
                  aria-selected={index === active}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => choose(entry)}
                >
                  <span className="ll-search-ico"><Icon size={17} strokeWidth={1.9} /></span>
                  <span className="ll-search-text"><strong>{entry.label}</strong><small>{entry.hint}</small></span>
                  <ArrowRight size={15} className="ll-search-arrow" />
                </button>
              </div>
            );
          })}
        </div>
        <footer className="ll-search-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
          <span><kbd>Enter</kbd> 打开</span>
          <span><kbd>Ctrl</kbd><kbd>K</kbd> 随时搜索</span>
        </footer>
      </section>
    </div>
  );
}
