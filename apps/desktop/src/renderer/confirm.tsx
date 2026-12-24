/**
 * Unified in-app confirmation dialog (dark/light theme aware) that replaces
 * native `window.confirm()` popups across the desktop renderer.
 *
 * Mount `<ConfirmHost />` once inside `App.tsx`. When no host is mounted (e.g.
 * isolated unit tests), `confirmAction` falls back cleanly to `window.confirm`.
 */
import { useEffect, useState } from 'react';
import { AlertTriangle } from 'lucide-react';

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (accepted: boolean) => void;
}

type Listener = (pending: PendingConfirm | null) => void;

let listener: Listener | null = null;
let queue: PendingConfirm[] = [];
let active: PendingConfirm | null = null;

function dispatchNext(): void {
  if (active || !listener) return;
  active = queue.shift() ?? null;
  listener(active);
}

function settle(accepted: boolean): void {
  const current = active;
  active = null;
  listener?.(null);
  current?.resolve(accepted);
  dispatchNext();
}

/** Shows a themed modal confirmation dialog and resolves to true when accepted. */
export function confirmAction(input: string | ConfirmOptions): Promise<boolean> {
  const options: ConfirmOptions = typeof input === 'string' ? { message: input } : input;
  if (!listener) {
    return Promise.resolve(typeof window !== 'undefined' && typeof window.confirm === 'function'
      ? window.confirm(options.message)
      : false);
  }
  return new Promise<boolean>((resolve) => {
    queue.push({ ...options, resolve });
    dispatchNext();
  });
}

/** Renders the active confirmation dialog inside the desktop shell. */
export function ConfirmHost(): React.JSX.Element | null {
  const [current, setCurrent] = useState<PendingConfirm | null>(null);

  useEffect(() => {
    listener = setCurrent;
    dispatchNext();
    return () => {
      if (listener === setCurrent) listener = null;
    };
  }, []);

  useEffect(() => {
    if (!current) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        settle(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [current]);

  if (!current) return null;

  return (
    <div
      className="modal-backdrop confirm-backdrop"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
      aria-describedby="confirm-dialog-message"
      onClick={(event) => {
        if (event.target === event.currentTarget) settle(false);
      }}
    >
      <div className="modal confirm-modal">
        <div className="modal-head">
          <h2 id="confirm-dialog-title" className="confirm-title">
            {current.danger ? <AlertTriangle size={16} strokeWidth={2.2} className="confirm-icon-danger" /> : null}
            <span>{current.title ?? (current.danger ? '确认危险操作' : '请确认操作')}</span>
          </h2>
        </div>
        <p id="confirm-dialog-message" className="confirm-message">{current.message}</p>
        <div className="modal-actions">
          <button type="button" className="btn-secondary" onClick={() => settle(false)}>
            {current.cancelLabel ?? '取消'}
          </button>
          <button
            type="button"
            className={current.danger ? 'btn-danger' : 'btn-primary'}
            autoFocus
            onClick={() => settle(true)}
          >
            {current.confirmLabel ?? '确认'}
          </button>
        </div>
      </div>
    </div>
  );
}
