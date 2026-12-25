/** Shared password generation, validation, copyable input and onboarding credential banner. */
import { useState } from 'react';
import { Check, Copy, Eye, EyeOff, RefreshCw, X } from 'lucide-react';

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const ALL_CHARS = UPPER + LOWER + DIGITS;

const ACCOUNT_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
const RESERVED_ACCOUNTS = new Set([
  'root', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail', 'news', 'uucp',
  'proxy', 'www-data', 'backup', 'list', 'irc', 'gnats', 'nobody', 'systemd-network',
  'systemd-resolve', 'messagebus', 'sshd', 'docker', 'adm', 'sudo', 'wheel',
]);

function randomIndex(max: number): number {
  const buf = new Uint32Array(1);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(buf);
    return buf[0] % max;
  }
  return Math.floor(Math.random() * max);
}

/**
 * Generates an unambiguous alphanumeric password (default 16 chars) guaranteed
 * to satisfy both platform (>= 8) and Linux server (>= 12 visible ASCII) rules.
 */
export function generateStrongPassword(length = 16): string {
  const size = Math.max(12, Math.min(64, Math.trunc(length)));
  const chars: string[] = [
    UPPER[randomIndex(UPPER.length)],
    LOWER[randomIndex(LOWER.length)],
    DIGITS[randomIndex(DIGITS.length)],
  ];
  while (chars.length < size) {
    chars.push(ALL_CHARS[randomIndex(ALL_CHARS.length)]);
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomIndex(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

export function validatePlatformPassword(value: string): string | null {
  if (value.length < 8) return '平台密码至少需要 8 位';
  if (value.length > 256) return '密码不能超过 256 位';
  return null;
}

export function validateLinuxPassword(value: string): string | null {
  if (value.length < 12) return '服务器账号密码至少需要 12 位';
  if (value.length > 64) return '服务器账号密码不能超过 64 位';
  if (value.includes(':') || value.includes('\n') || value.includes('\r')) {
    return '密码不能包含冒号或换行';
  }
  if (/\s/u.test(value)) return '密码不能包含空格';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 33 || code > 126) return '服务器密码只能使用可见 ASCII 字符';
  }
  return null;
}

export function validateLinuxAccountName(value: string): string | null {
  const name = value.trim();
  if (!name) return '请填写服务器账号名';
  if (name !== name.toLowerCase()) return '账号名只能使用小写字母';
  if (!ACCOUNT_RE.test(name)) {
    return '只能包含小写字母、数字、下划线或短横线，且以字母或下划线开头（最多 32 位）';
  }
  if (RESERVED_ACCOUNTS.has(name)) return '不能使用系统保留账号名';
  return null;
}

export function suggestLinuxAccount(candidates: Array<string | null | undefined>): string {
  for (const raw of candidates) {
    if (!raw) continue;
    const lowered = raw.trim().toLowerCase();
    if (lowered && validateLinuxAccountName(lowered) === null) return lowered;
  }
  return '';
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export interface PasswordInputProps {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  mode?: 'platform' | 'linux';
  optional?: boolean;
  disabled?: boolean;
  autoComplete?: string;
  ariaLabel?: string;
}

export function PasswordInput(props: PasswordInputProps): React.JSX.Element {
  const [visible, setVisible] = useState(false);
  const [copied, setCopied] = useState(false);

  const issue = props.value
    ? (props.mode === 'linux' ? validateLinuxPassword(props.value) : validatePlatformPassword(props.value))
    : null;

  function generate(): void {
    const next = generateStrongPassword(16);
    props.onChange(next);
    setVisible(true);
    setCopied(false);
  }

  async function copy(): Promise<void> {
    if (!props.value) return;
    if (await copyToClipboard(props.value)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  }

  return (
    <div className="pwd-field">
      <div className="pwd-input-row">
        <input
          className="text-input pwd-input"
          type={visible ? 'text' : 'password'}
          value={props.value}
          disabled={props.disabled}
          autoComplete={props.autoComplete ?? 'new-password'}
          placeholder={props.placeholder ?? (props.mode === 'linux' ? '至少 12 位可见 ASCII 字符' : '至少 8 位')}
          aria-label={props.ariaLabel}
          onChange={(event) => props.onChange(event.target.value)}
        />
        <button
          type="button"
          className="btn-secondary pwd-icon-btn"
          disabled={props.disabled}
          title={visible ? '隐藏密码' : '显示密码'}
          aria-label={visible ? '隐藏密码' : '显示密码'}
          onClick={() => setVisible((v) => !v)}
        >
          {visible ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
        <button
          type="button"
          className="btn-secondary pwd-action-btn"
          disabled={props.disabled}
          title="随机生成 16 位强密码"
          onClick={generate}
        >
          <RefreshCw size={13} />
          <span>随机</span>
        </button>
        <button
          type="button"
          className="btn-secondary pwd-icon-btn"
          disabled={props.disabled || !props.value}
          title={copied ? '已复制' : '复制密码'}
          aria-label={copied ? '已复制' : '复制密码'}
          onClick={() => void copy()}
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      </div>
      {issue ? <span className="pwd-hint is-error">{issue}</span> : null}
    </div>
  );
}

export interface OnboardingCredential {
  title: string;
  displayName?: string;
  platformUrl?: string;
  loginUsername?: string;
  platformPassword?: string;
  serverAccount?: string;
  serverPassword?: string;
  hosts?: string[];
}

export function formatCredentialText(cred: OnboardingCredential): string {
  const lines: string[] = [];
  if (cred.displayName) lines.push(`姓名：${cred.displayName}`);
  if (cred.platformUrl) lines.push(`平台地址：${cred.platformUrl}`);
  if (cred.loginUsername) lines.push(`平台登录名：${cred.loginUsername}`);
  if (cred.platformPassword) lines.push(`平台初始密码：${cred.platformPassword}（首次登录需修改）`);
  if (cred.hosts && cred.hosts.length > 0) {
    lines.push(`已开通服务器：${cred.hosts.join('、')}`);
    if (cred.serverAccount) lines.push(`服务器用户名：${cred.serverAccount}`);
    if (cred.serverPassword && cred.serverPassword !== cred.platformPassword) {
      lines.push(`服务器初始密码：${cred.serverPassword}`);
    } else if (cred.serverPassword && !cred.platformPassword) {
      lines.push(`服务器初始密码：${cred.serverPassword}`);
    } else if (cred.serverPassword) {
      lines.push('服务器初始密码：与平台初始密码相同');
    }
  }
  return lines.join('\n');
}

export function CredentialBanner(props: {
  credential: OnboardingCredential;
  onDismiss: () => void;
}): React.JSX.Element {
  const [copied, setCopied] = useState(false);
  const text = formatCredentialText(props.credential);

  async function copyAll(): Promise<void> {
    if (await copyToClipboard(text)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    }
  }

  return (
    <div className="cred-banner" role="status">
      <div className="cred-banner-head">
        <strong>{props.credential.title}</strong>
        <div className="page-actions">
          <button type="button" className="btn-primary pwd-action-btn" onClick={() => void copyAll()}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? '已复制全部信息' : '一键复制发给同学'}</span>
          </button>
          <button
            type="button"
            className="btn-link"
            aria-label="关闭凭据提示"
            onClick={props.onDismiss}
          >
            <X size={15} />
          </button>
        </div>
      </div>
      <pre className="cred-banner-body">{text}</pre>
      <p className="muted small" style={{ margin: 0 }}>密码仅在本次显示，关闭或刷新后不再保留明文。</p>
    </div>
  );
}
