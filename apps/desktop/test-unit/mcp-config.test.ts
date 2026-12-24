import { describe, expect, it } from 'vitest';
import { claudeCodeMcpCommand, mcpEndpointUrl, mcpJsonSnippet } from '../src/renderer/mcpConfig';

describe('MCP config helpers', () => {
  it('builds /mcp endpoint URL from server base URL', () => {
    expect(mcpEndpointUrl('https://k80.lab:18443/')).toBe('https://k80.lab:18443/mcp');
    expect(mcpEndpointUrl('https://k80.lab:18443/mcp')).toBe('https://k80.lab:18443/mcp');
    expect(mcpEndpointUrl('')).toBe('https://<server>/mcp');
  });

  it('formats Claude Code CLI command and valid JSON config with token or placeholder', () => {
    const cmd = claudeCodeMcpCommand('https://k80.lab:18443', 'smk_test_123');
    expect(cmd).toContain('--transport http lab-server-monitor "https://k80.lab:18443/mcp"');
    expect(cmd).toContain('Authorization: Bearer smk_test_123');

    const json = JSON.parse(mcpJsonSnippet('https://k80.lab:18443/', null));
    expect(json.mcpServers['lab-server-monitor']).toEqual({
      type: 'http',
      url: 'https://k80.lab:18443/mcp',
      headers: {
        Authorization: 'Bearer smk_你的令牌',
      },
    });
  });
});
