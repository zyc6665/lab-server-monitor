/**
 * Helpers for formatting MCP Streamable HTTP connection snippets from the
 * currently connected server URL and an `smk_` API token.
 */

const PLACEHOLDER_TOKEN = 'smk_你的令牌';

/** Normalises a server base URL into its `/mcp` endpoint URL. */
export function mcpEndpointUrl(serverUrl: string | null | undefined): string {
  const base = (serverUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) return 'https://<server>/mcp';
  if (base.endsWith('/mcp')) return base;
  return `${base}/mcp`;
}

/** One-line Claude Code CLI command to register this platform as an HTTP MCP server. */
export function claudeCodeMcpCommand(serverUrl: string | null | undefined, token?: string | null): string {
  const url = mcpEndpointUrl(serverUrl);
  const secret = (token ?? '').trim() || PLACEHOLDER_TOKEN;
  return `claude mcp add --transport http lab-server-monitor "${url}" --header "Authorization: Bearer ${secret}"`;
}

/** Generic JSON config block compatible with Cursor, VS Code, Windsurf, and MCP clients. */
export function mcpJsonSnippet(serverUrl: string | null | undefined, token?: string | null): string {
  const url = mcpEndpointUrl(serverUrl);
  const secret = (token ?? '').trim() || PLACEHOLDER_TOKEN;
  return JSON.stringify(
    {
      mcpServers: {
        'lab-server-monitor': {
          type: 'http',
          url,
          headers: {
            Authorization: `Bearer ${secret}`,
          },
        },
      },
    },
    null,
    2,
  );
}

/** Best-effort clipboard write that works in Electron and modern browsers. */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to a hidden textarea below.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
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
