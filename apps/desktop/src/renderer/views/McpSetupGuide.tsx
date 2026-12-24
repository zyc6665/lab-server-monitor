/**
 * Shared MCP client setup guide and newly-created token banner,
 * used in both `ProfileView` (member self-service) and `AccessView` (admin).
 */
import { useState } from 'react';
import { Check, Copy, FileCode2, Info, KeyRound, Plug, SlidersHorizontal, Terminal } from 'lucide-react';
import { Pill } from '../components';
import { claudeCodeMcpCommand, copyToClipboard, mcpEndpointUrl, mcpJsonSnippet } from '../mcpConfig';

type ClientTab = 'claude' | 'json' | 'headers';

const MEMBER_CAPABILITIES = [
  '主机与 GPU 实时状态',
  '容器搜索与认领',
  '账号绑定申请',
  'GPU 预约与取消',
  '个人告警查看与确认',
];

const ADMIN_CAPABILITIES = [
  '全集群主机与磁盘健康',
  '容器归属与审批队列',
  '平台账号与成员管理',
  'GPU 预约与告警处理',
  '定时任务查看与触发',
];

/** Copy button with icon feedback (`Copy` -> `Check`). */
function CopyButton(props: {
  text: string;
  label: string;
  copiedLabel?: string;
  variant?: 'secondary' | 'ghost';
}): React.JSX.Element {
  const [copied, setCopied] = useState(false);

  async function handleCopy(): Promise<void> {
    const ok = await copyToClipboard(props.text);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }

  return (
    <button
      type="button"
      className={props.variant === 'ghost' ? 'mcp-copy-ghost' : 'btn-secondary mcp-copy-btn'}
      onClick={() => void handleCopy()}
    >
      {copied ? <Check size={14} strokeWidth={2.2} /> : <Copy size={14} strokeWidth={2} />}
      <span>{copied ? (props.copiedLabel ?? '已复制') : props.label}</span>
    </button>
  );
}

/** One-time reveal banner shown immediately after generating a new `smk_` token. */
export function TokenRevealBanner(props: {
  token: string;
  onDismiss: () => void;
  standalone?: boolean;
}): React.JSX.Element {
  return (
    <div className={`mcp-token-banner${props.standalone ? ' is-standalone' : ''}`} role="status">
      <div className="mcp-token-banner-head">
        <div className="mcp-token-banner-title">
          <KeyRound size={15} strokeWidth={2} />
          <strong>新令牌已生成</strong>
          <Pill text="仅显示这一次，请立即保存" tone="warn" />
        </div>
        <div className="mcp-snippet-actions">
          <CopyButton text={props.token} label="复制令牌" />
          <button type="button" className="btn-link" onClick={props.onDismiss}>隐藏</button>
        </div>
      </div>
      <code className="mcp-token-value">{props.token}</code>
    </div>
  );
}

/** Interactive MCP setup card body with endpoint bar, capability chips, and client tabs. */
export function McpSetupGuide(props: {
  serverUrl: string;
  token?: string | null;
  mode: 'member' | 'admin';
}): React.JSX.Element {
  const [clientTab, setClientTab] = useState<ClientTab>('claude');
  const hasLiveToken = Boolean(props.token && props.token.trim() !== '');
  const endpoint = mcpEndpointUrl(props.serverUrl);
  const cliCommand = claudeCodeMcpCommand(props.serverUrl, props.token);
  const jsonConfig = mcpJsonSnippet(props.serverUrl, props.token);
  const authHeader = `Bearer ${(props.token ?? '').trim() || 'smk_你的令牌'}`;
  const capabilities = props.mode === 'admin' ? ADMIN_CAPABILITIES : MEMBER_CAPABILITIES;

  return (
    <div className="mcp-guide">
      <div className="mcp-endpoint-strip">
        <div className="mcp-endpoint-main">
          <span className="mcp-endpoint-badge">
            <Plug size={13} strokeWidth={2.2} />
            Streamable HTTP
          </span>
          <code className="mcp-endpoint-url" title={endpoint}>{endpoint}</code>
        </div>
        <CopyButton text={endpoint} label="复制端点" />
      </div>

      <div className="mcp-caps" aria-label="可用 MCP 工具能力">
        <span className="mcp-caps-label">支持能力</span>
        {capabilities.map((cap) => (
          <span key={cap} className="mcp-cap-chip">{cap}</span>
        ))}
      </div>

      <div className="mcp-client-bar">
        <div className="tabs mcp-client-tabs" role="tablist" aria-label="选择 MCP 客户端类型">
          <button
            type="button"
            role="tab"
            aria-selected={clientTab === 'claude'}
            className={`tab ${clientTab === 'claude' ? 'is-active' : ''}`}
            onClick={() => setClientTab('claude')}
          >
            <Terminal size={13} strokeWidth={2} />
            <span>Claude Code</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={clientTab === 'json'}
            className={`tab ${clientTab === 'json' ? 'is-active' : ''}`}
            onClick={() => setClientTab('json')}
          >
            <FileCode2 size={13} strokeWidth={2} />
            <span>Cursor / VS Code</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={clientTab === 'headers'}
            className={`tab ${clientTab === 'headers' ? 'is-active' : ''}`}
            onClick={() => setClientTab('headers')}
          >
            <SlidersHorizontal size={13} strokeWidth={2} />
            <span>通用客户端参数</span>
          </button>
        </div>
        <Pill
          text={hasLiveToken ? '已自动填入新令牌' : '当前为占位符，生成令牌后自动填入'}
          tone={hasLiveToken ? 'ok' : 'muted'}
        />
      </div>

      {clientTab === 'claude' ? (
        <div className="mcp-code-card">
          <div className="mcp-code-head">
            <span className="mcp-code-title">终端命令 · 运行一次即可完成注册</span>
            <CopyButton text={cliCommand} label="复制命令" variant="ghost" />
          </div>
          <pre className="mcp-code">{cliCommand}</pre>
        </div>
      ) : null}

      {clientTab === 'json' ? (
        <div className="mcp-code-card">
          <div className="mcp-code-head">
            <span className="mcp-code-title">mcp.json · 适用于 .cursor/mcp.json 或 .vscode/mcp.json</span>
            <CopyButton text={jsonConfig} label="复制 JSON" variant="ghost" />
          </div>
          <pre className="mcp-code">{jsonConfig}</pre>
        </div>
      ) : null}

      {clientTab === 'headers' ? (
        <div className="mcp-kv-card">
          <div className="mcp-kv-row">
            <span className="mcp-kv-key">Transport</span>
            <code className="mcp-kv-val">Streamable HTTP (POST)</code>
          </div>
          <div className="mcp-kv-row">
            <span className="mcp-kv-key">URL</span>
            <code className="mcp-kv-val">{endpoint}</code>
            <CopyButton text={endpoint} label="复制" variant="ghost" />
          </div>
          <div className="mcp-kv-row">
            <span className="mcp-kv-key">Header</span>
            <code className="mcp-kv-val">Authorization: {authHeader}</code>
            <CopyButton text={authHeader} label="复制值" variant="ghost" />
          </div>
        </div>
      ) : null}

      <p className="mcp-footnote">
        <Info size={13} strokeWidth={2} />
        <span>
          {props.mode === 'admin'
            ? 'REST 接口对 smk_ 令牌始终强制只读；/mcp 按令牌角色开放读写与管理能力，并记录审计日志。'
            : '个人令牌仅限你本人已绑定的主机与个人资源；若服务端使用自签名 HTTPS 证书，请先在客户端信任该证书。'}
        </span>
      </p>
    </div>
  );
}
