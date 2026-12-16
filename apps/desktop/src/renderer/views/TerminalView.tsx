/** In-app SSH terminal backed by the server's session API and SSE stream. */
import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { bridge, fetchJson } from '../bridge';
import { Card, ErrorBanner, Loading } from '../components';
import type { HostEntry } from '../api-types';
import { decodeChunk } from '../terminal-data';

interface TerminalBridge {
  create(host: string, cols: number, rows: number): Promise<{ sessionId?: string; error?: string }>;
  input(sessionId: string, data: string): Promise<boolean>;
  resize(sessionId: string, cols: number, rows: number): Promise<boolean>;
  close(sessionId: string): Promise<boolean>;
  onData(callback: (payload: unknown) => void): () => void;
  onEnd(callback: (payload: unknown) => void): () => void;
}

function terminalBridge(): TerminalBridge | null {
  const value = (bridge() as unknown as { terminal?: TerminalBridge }).terminal;
  return value ?? null;
}

export function TerminalView(): React.JSX.Element {
  const [hosts, setHosts] = useState<HostEntry[] | null>(null);
  const [host, setHost] = useState('');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  useEffect(() => {
    fetchJson<{ hosts: HostEntry[] }>('/api/settings/hosts')
      .then((payload) => {
        setHosts(payload.hosts);
        if (payload.hosts.length > 0) setHost((current) => current || payload.hosts[0].name);
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '读取主机失败'));
  }, []);

  useEffect(() => {
    if (!sessionId || !boxRef.current) return undefined;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'Consolas, "Cascadia Mono", monospace',
      fontSize: 14,
      lineHeight: 1.2,
      theme: {
        background: '#0f1720',
        foreground: '#d8e1ea',
        cursor: '#7dd3fc',
        cursorAccent: '#0f1720',
        selectionBackground: '#2d4f6b',
        black: '#3b4048',
        red: '#e06c75',
        green: '#98c379',
        yellow: '#e5c07b',
        blue: '#61afef',
        magenta: '#c678dd',
        cyan: '#56b6c2',
        white: '#dcdfe4',
        brightBlack: '#5c6370',
        brightRed: '#ff7b86',
        brightGreen: '#b5e890',
        brightYellow: '#f0cf8a',
        brightBlue: '#82c4ff',
        brightMagenta: '#d996f0',
        brightCyan: '#7fd4de',
        brightWhite: '#ffffff',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(boxRef.current);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;

    const api = terminalBridge();
    const current = sessionId;
    const offData = api?.onData((payload) => {
      const event = payload as { sessionId?: string; data?: string };
      if (event.sessionId === current && typeof event.data === 'string') term.write(decodeChunk(event.data));
    });
    const offEnd = api?.onEnd((payload) => {
      const event = payload as { sessionId?: string };
      if (event.sessionId === current) term.write('\r\n\x1b[33m[连接已断开]\x1b[0m\r\n');
    });
    const inputSub = term.onData((data) => {
      void api?.input(current, data);
    });
    const onResize = (): void => {
      fit.fit();
      void api?.resize(current, term.cols, term.rows);
    };
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      inputSub.dispose();
      offData?.();
      offEnd?.();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [sessionId]);

  async function connect(): Promise<void> {
    const api = terminalBridge();
    if (!api) {
      setError('当前环境不支持终端');
      return;
    }
    if (!host) {
      setError('请先选择主机');
      return;
    }
    setConnecting(true);
    setError(null);
    try {
      // Fit once against a hidden terminal so the server gets a real size.
      const cols = termRef.current?.cols ?? 100;
      const rows = termRef.current?.rows ?? 30;
      const result = await api.create(host, cols, rows);
      if (!result.sessionId) {
        setError(result.error ?? '无法打开终端');
        return;
      }
      setSessionId(result.sessionId);
      // The session starts at the fitted size; wait a tick then sync again.
      window.setTimeout(() => {
        const term = termRef.current;
        if (term) void api.resize(result.sessionId as string, term.cols, term.rows);
      }, 300);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法打开终端');
    } finally {
      setConnecting(false);
    }
  }

  async function disconnect(): Promise<void> {
    const api = terminalBridge();
    if (api && sessionId) await api.close(sessionId);
    setSessionId(null);
  }

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>终端</h1>
          <p className="page-sub">通过中心服务直接连到主机，只对管理员开放。关闭页面或断开即结束会话。</p>
        </div>
      </header>
      {error ? <ErrorBanner message={error} /> : null}
      {hosts === null ? <Loading text="正在读取主机清单…" /> : (
        <Card title="SSH 终端" action={
          <div className="page-actions">
            <select className="text-input" value={host} disabled={sessionId !== null} onChange={(e) => setHost(e.target.value)}>
              {hosts.map((row) => <option key={row.name} value={row.name}>{row.name}（{row.host}）</option>)}
            </select>
            {sessionId ? (
              <button type="button" className="btn-secondary" onClick={() => void disconnect()}>断开</button>
            ) : (
              <button type="button" className="btn-primary" disabled={connecting || hosts.length === 0} onClick={() => void connect()}>
                {connecting ? '正在连接…' : '连接'}
              </button>
            )}
          </div>
        }>
          {sessionId ? <div className="terminal-box" ref={boxRef} /> : (
            <div className="terminal-standby" role="status">
              <span aria-hidden="true">&gt;<i /></span>
              <strong>{connecting ? '正在连接主机…' : '终端未连接'}</strong>
              <p>{connecting ? host : '选择主机并点击「连接」以开始会话'}</p>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
