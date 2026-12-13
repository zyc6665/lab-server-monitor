import { useState } from 'react';
import { bridge } from '../bridge';

export function ExportButton({ kind, label }: {
  kind: Parameters<ReturnType<typeof bridge>['api']['download']>[0]; label: string;
}): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function download(): Promise<void> {
    setBusy(true);
    setMessage('');
    try {
      if (await bridge().api.download(kind)) setMessage('已保存');
    } catch (error) { setMessage(error instanceof Error ? error.message : '导出失败'); }
    finally { setBusy(false); }
  }
  return <div>
    <button className="btn-secondary" disabled={busy} onClick={() => void download()}>{busy ? '正在导出…' : label}</button>
    {message && <span className="cell-note" role="status">{message}</span>}
  </div>;
}
