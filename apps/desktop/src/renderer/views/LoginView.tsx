import { useState, type FormEvent } from 'react';
import { ArrowLeft, ArrowRight, ChevronRight, CircleHelp, Eye, EyeOff, LockKeyhole, Server, ShieldCheck, UserRound } from 'lucide-react';
import type { Identity } from '../../shared/types';
import { bridge } from '../bridge';
import { ClusterCore, Mark } from '../Brand';
import { homeFor } from '../home';
import { loadPreference, savePreference } from '../preferences';
import { RegisterView } from './RegisterView';

type Portal = 'member' | 'manage';
const titles = { member: '实验室成员', manage: '管理与运维' };

export function LaunchProgress({ message }: { message: string }): React.JSX.Element {
  return <div className="ll-wait" role="status" aria-live="polite">
    <div className="ll-orbit" aria-hidden="true">
      <i /><i /><i /><Mark />
    </div>
    <h2>LiaoLab</h2>
    <span className="ll-sub" key={message}>{message}</span>
  </div>;
}

function SymbolIcon({ role }: { role: Portal }): React.JSX.Element {
  const Glyph = role === 'member' ? UserRound : ShieldCheck;
  return <span className={'ll-symbol ' + role}><Glyph aria-hidden="true" /></span>;
}

export function LoginView(props: {
  serverUrl: string;
  canRemember: boolean;
  reason?: string | null;
  onSignedIn: (identity: Identity, notice?: string) => void;
  onSettings: () => void;
}): React.JSX.Element {
  const [role, setRole] = useState<Portal | null>(null);
  const [registering, setRegistering] = useState(false);
  const [help, setHelp] = useState(false);
  const [username, setUsername] = useState('');
  const [secret, setSecret] = useState('');
  const [rememberName, setRememberName] = useState(false);
  const [staySignedIn, setStaySignedIn] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [error, setError] = useState('');
  const [progress, setProgress] = useState('');
  const nameKey = (choice: Portal) => 'account:' + props.serverUrl + ':' + choice;

  function choose(choice: Portal | null): void {
    const saved = choice ? loadPreference(nameKey(choice)) : '';
    setUsername(saved);
    setRememberName(!!saved);
    setStaySignedIn(false);
    setSecret('');
    setReveal(false);
    setError('');
    setRole(choice);
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!role || progress || !secret || !username.trim()) return;
    setError('');
    setReveal(false);
    try {
      const api = bridge().api;
      setProgress('正在连接中心服务器…');
      if (!await api.probe()) throw new Error('连接未建立，请检查网络、服务器地址和证书。');
      setProgress('正在验证身份…');
      const result = await api.login(username.trim(), secret, staySignedIn, props.serverUrl);
      if (!result.ok) throw new Error(result.error || '登录失败，请重试。');
      setProgress('正在读取账号权限…');
      const identity = result.identity ?? await api.identity();
      if (!identity?.logged_in) throw new Error('未获取到有效登录，请重新登录。');
      savePreference(nameKey(role), rememberName ? username.trim() : '');
      const actual = homeFor(identity) === 'member' ? 'member' : 'manage';
      const notice = actual !== role ? '已按账号权限进入' + titles[actual] + '工作台。' : '';
      props.onSignedIn(identity, [notice, result.notice].filter(Boolean).join(' '));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法连接中心服务器。');
    } finally {
      setSecret('');
      setProgress('');
    }
  }

  return <main className="ll-screen">
    <div className="ll-portal">
      <ClusterCore busy={!!progress} />
      <div key={progress ? 'busy' : help ? 'help' : role ?? 'welcome'}
        className={help || role ? 'll-sign' : 'll-hello'}>
        {progress ? <LaunchProgress message={progress} /> : help ? <div className="ll-help">
          <div className="ll-line"><h2>使用帮助</h2><CircleHelp /></div>
          <p>查看个人主机、资源和告警，请选择「实验室成员」。维护集群请选择「管理与运维」。可用功能由登录账号决定。</p>
          <p>首次连接时请核对管理员提供的证书指纹。需要开通账号或重置密码，请联系实验室管理员。</p>
          <button className="ll-go" onClick={() => setHelp(false)}><ArrowLeft size={17} />返回</button>
        </div> : registering ? <RegisterView
          serverUrl={props.serverUrl}
          onBack={() => setRegistering(false)}
          onRegistered={(name) => { setRegistering(false); choose('member'); setUsername(name); }}
        /> : role ? <form onSubmit={submit} className="ll-form">
          <div className="ll-line">
            <SymbolIcon role={role} />
            <button type="button" className="ll-quiet" onClick={() => choose(null)}><ArrowLeft size={16} />切换身份</button>
          </div>
          <div className="ll-title"><h2>{titles[role]}登录</h2>
            <button type="button" className="ll-server" onClick={props.onSettings}>
              <Server size={15} />{props.serverUrl}<ChevronRight size={14} />
            </button>
          </div>
          {props.serverUrl.startsWith('http:') && <p className="ll-problem">当前为未加密连接，请核对服务器地址。</p>}
          <label>账号<span className="ll-field"><UserRound size={17} />
            <input value={username} autoFocus={!username} autoComplete="username" required maxLength={128}
              placeholder="请输入账号" onChange={e => setUsername(e.target.value)} /></span></label>
          <div className="ll-password">
            <label htmlFor="ll-secret">密码</label>
            <span className="ll-field"><LockKeyhole size={17} />
              <input id="ll-secret" autoFocus={!!username} type={reveal ? 'text' : 'password'} value={secret}
                maxLength={512} autoComplete="current-password" required placeholder="请输入密码" onChange={e => setSecret(e.target.value)} />
              <button type="button" className="ll-icon" aria-label={reveal ? '隐藏密码' : '显示密码'} aria-pressed={reveal}
                onClick={() => setReveal(!reveal)}>{reveal ? <EyeOff size={17} /> : <Eye size={17} />}</button>
            </span>
          </div>
          <div className="ll-login-options">
            <label><input type="checkbox" checked={rememberName} onChange={e => {
              setRememberName(e.target.checked);
              if (!e.target.checked) savePreference(nameKey(role), '');
            }} />记住账号</label>
            {props.canRemember && <label title="仅在个人设备上启用，有效期以服务器为准">
              <input type="checkbox" checked={staySignedIn} onChange={e => setStaySignedIn(e.target.checked)} />保持登录
            </label>}
          </div>
          {error && <p role="alert" className="ll-problem">{error}</p>}
          <button type="submit" className="ll-go" disabled={!username.trim() || !secret}>登录<ArrowRight size={17} /></button>
        </form> : <>
          <div className="portal-tag">LIAOLAB / ACCESS</div>
          <h1 className="ll-welcome">欢迎登录</h1>
          <p className="ll-prompt">请选择身份，进入你的工作空间</p>
          <div className="ll-roles">
            {(['member', 'manage'] as const).map(choice => <button type="button" key={choice}
              className="ll-choice" onClick={() => choose(choice)}>
              <SymbolIcon role={choice} />
              <span className="ll-arrow"><ArrowRight size={16} /></span>
              <strong>{titles[choice]}</strong>
              <small>{choice === 'member' ? '查看我的服务器与资源用量' : '管理集群、告警与账号'}</small>
            </button>)}
          </div>
          <button type="button" className="ll-quiet" onClick={() => setRegistering(true)}>没有账号？用邀请码注册</button>
          {props.reason && <p role="alert" className="ll-problem">{props.reason}</p>}
        </>}
      </div>
    </div>
    <footer className="ll-foot">
      <button type="button" className="ll-quiet" disabled={!!progress} onClick={props.onSettings}><Server />中心服务器<ChevronRight /></button>
      <button type="button" className="ll-quiet" disabled={!!progress} onClick={() => setHelp(!help)}><CircleHelp />{help ? '返回' : '使用帮助'}</button>
    </footer>
  </main>;
}
