/**
 * Client settings: the certificates this client trusts and a way to forget one.
 *
 * Forgetting is deliberately easy to reach and hard to trigger by accident: the
 * row asks for a second click, and the panel spells out that the next connection
 * will prompt again.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TrustedCertificateView } from '../../shared/types';
import { bridge, formatTime } from '../bridge';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';

/**
 * Renders a stored fingerprint as colon-separated uppercase pairs, grouped in
 * four blocks of eight bytes so the value stays readable when it wraps.
 */
export function displayFingerprint(value: string): string {
  const hex = value.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  const pairs: string[] = [];
  for (let index = 0; index + 1 < hex.length; index += 2) {
    pairs.push(hex.slice(index, index + 2));
  }
  const blocks: string[] = [];
  for (let index = 0; index < pairs.length; index += 8) {
    blocks.push(pairs.slice(index, index + 8).join(':'));
  }
  return blocks.join(' ');
}

/** Shortens an ISO timestamp to a date, keeping invalid values as-is. */
function formatDate(value: string): string {
  if (value === '') return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('zh-CN');
}

interface UpdateStatus {
  status?: string;
  version?: string;
  percent?: number;
  error?: string;
}

const UPDATE_TEXT: Record<string, string> = {
  checking: '正在检查更新…',
  available: '发现新版本',
  'up-to-date': '已是最新版本',
  downloading: '正在下载…',
  downloaded: '下载完成，可以安装',
  error: '检查更新失败',
};

export function SettingsView(props: {
  currentUrl: string;
  currentOrigin: string;
  onClose(): void;
}): React.JSX.Element {
  const [certificates, setCertificates] = useState<TrustedCertificateView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [update, setUpdate] = useState<UpdateStatus>({ status: '' });
  const [switching, setSwitching] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      const rows = await bridge().api.trustedCertificates();
      setCertificates(rows);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法读取已信任的证书');
      setCertificates([]);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const stop = bridge().onUpdateStatus?.((payload) => {
      setUpdate((payload ?? {}) as UpdateStatus);
    });
    return () => stop?.();
  }, []);

  async function checkUpdate(): Promise<void> {
    setUpdate({ status: 'checking' });
    try {
      const result = (await bridge().checkForUpdate?.(true)) ?? {};
      setUpdate((current) => ({ ...(result as UpdateStatus), ...current }));
    } catch (cause) {
      setUpdate({ status: 'error', error: cause instanceof Error ? cause.message : '检查更新失败' });
    }
  }

  async function switchServer(): Promise<void> {
    setSwitching(true);
    try {
      await bridge().api.switchServer();
    } finally {
      setSwitching(false);
    }
  }

  async function forget(origin: string): Promise<void> {
    setBusy(true);
    try {
      const ok = await bridge().api.forgetCertificate(origin);
      if (!ok) {
        setError('删除失败，请重试');
        return;
      }
      setNotice(
        origin === props.currentOrigin
          ? '已忘记当前服务器的证书，下次连接时会重新确认'
          : '已忘记该服务器的证书',
      );
      setConfirmed(null);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除失败，请重试');
    } finally {
      setBusy(false);
    }
  }

  const panel = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = panel.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const rows = certificates ?? [];

  return (
    <dialog ref={panel} className="ll-client" aria-label="客户端设置" onCancel={props.onClose}>
      <div className="modal">
        <div className="modal-head">
          <div>
            <h1>客户端设置</h1>
            <p className="modal-sub">连接、更新与证书信任</p>
          </div>
          <button type="button" className="btn-secondary" onClick={props.onClose}>关闭</button>
        </div>

        {error ? <ErrorBanner message={error} onRetry={() => void load()} /> : null}
        {notice ? <p className="settings-notice" role="status">{notice}</p> : null}

        <Card title="中心服务器" hint={props.currentUrl || '未连接'}>
          <p className="settings-note">
            切换后将重新校验证书并要求登录。
          </p>
          <div className="settings-actions">
            <button type="button" className="btn-secondary" disabled={switching} onClick={() => void switchServer()}>
              切换服务器地址
            </button>
          </div>
        </Card>

        <Card title="客户端更新">
          <p className="settings-note">
            可从 GitHub Releases 获取最新的正式版本。
            {update.status ? ` 当前状态：${UPDATE_TEXT[update.status] ?? update.status}` : ''}
            {update.version ? `（${update.version}）` : ''}
            {update.status === 'downloading' && typeof update.percent === 'number'
              ? ` · ${update.percent.toFixed(0)}%`
              : ''}
            {update.status === 'error' && update.error ? `：${update.error}` : ''}
          </p>
          <div className="settings-actions">
            <button type="button" className="btn-secondary" onClick={() => void checkUpdate()}>
              检查更新
            </button>
            {update.status === 'available' ? (
              <button
                type="button"
                className="btn-primary"
                onClick={() => void bridge().downloadUpdate?.()}
              >
                下载更新
              </button>
            ) : null}
            {update.status === 'downloaded' ? (
              <button
                type="button"
                className="btn-primary"
                onClick={() => void bridge().installUpdate?.()}
              >
                重启并安装
              </button>
            ) : null}
          </div>
        </Card>

        <Card title="已信任的服务器证书" hint={`${rows.length} 项`}>
          <p className="settings-note">
            首次连接时请与管理员核对证书指纹。忘记证书后，下次连接时将重新询问。
          </p>
          {certificates === null ? (
            <Loading />
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>服务器</th>
                    <th>证书主体</th>
                    <th>SHA-256 指纹</th>
                    <th>有效期至</th>
                    <th>信任时间</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 ? (
                    <EmptyRow colSpan={6} text="还没有已信任的证书，首次连接时会自动询问" />
                  ) : (
                    rows.map((row) => {
                      const isCurrent = row.origin === props.currentOrigin;
                      const awaiting = confirmed === row.origin;
                      return (
                        <tr key={row.origin} data-origin={row.origin}>
                          <td className="cell-strong">
                            {row.origin}
                            {isCurrent ? <span className="cell-sub">当前连接的服务器</span> : null}
                          </td>
                          <td className="cell-muted">{row.subject || '—'}</td>
                          <td className="cell-fingerprint" title={row.fingerprint256}>
                            {displayFingerprint(row.fingerprint256)}
                          </td>
                          <td className="cell-muted">{formatDate(row.validTo)}</td>
                          <td className="cell-muted">{formatTime(row.trustedAt)}</td>
                          <td className="row-actions">
                            {awaiting ? (
                              <>
                                <button
                                  type="button"
                                  className="btn-danger"
                                  disabled={busy}
                                  onClick={() => void forget(row.origin)}
                                >
                                  确认忘记
                                </button>
                                <button
                                  type="button"
                                  className="btn-link"
                                  disabled={busy}
                                  onClick={() => setConfirmed(null)}
                                >
                                  取消
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                className="btn-link btn-link-danger"
                                disabled={busy}
                                onClick={() => setConfirmed(row.origin)}
                              >
                                忘记
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <p className="settings-foot">
          <Pill text="安全提示" tone="muted" />
          如果你没有更换过服务器证书，却看到指纹变化，请先取消连接并检查网络或被中间人劫持的可能。
        </p>
      </div>
    </dialog>
  );
}
