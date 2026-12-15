import '@xterm/xterm/css/xterm.css';
import './business.css';
import './views/host-detail.css';
import './views/dashboard.css';
import './brand.css';
import './shell.css';
import './ui-kit.css';
/** Renderer entry point. */
import { createRoot } from 'react-dom/client';
import { App } from './App';

const container = document.getElementById('root');
if (!container) {
  throw new Error('#root missing');
}
createRoot(container).render(<App />);
