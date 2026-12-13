import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { httpRequest, type CookieJar, type TlsTrust } from './api-client';

export const attachments = {
  backup: { path: '/api/system/backup', title: '数据库备份', name: 'servermonitor-backup', ext: 'db', mime: 'application/octet-stream' },
  config: { path: '/api/system/config-export', title: '脱敏配置', name: 'servermonitor-config', ext: 'json', mime: 'application/json' },
  logs: { path: '/api/logs/download', title: '服务日志', name: 'servermonitor', ext: 'log', mime: 'text/plain' },
  mine: { path: '/api/my/export', title: '我的服务器', name: 'my-servers', ext: 'csv', mime: 'text/csv' },
} as const;

export type ExportKind = keyof typeof attachments;

export function isExportKind(kind: unknown): kind is ExportKind {
  return typeof kind === 'string' && Object.hasOwn(attachments, kind);
}

/** Stream into a sibling file. A failed or interrupted transfer leaves any previous backup intact. */
export async function saveAttachment(baseUrl: string, jar: CookieJar, trust: TlsTrust | undefined,
  kind: ExportKind, destination: string): Promise<void> {
  const spec = attachments[kind];
  const temp = destination + '.' + randomUUID() + '.part';
  try {
    await httpRequest(baseUrl, spec.path, jar, {
      timeoutMs: 120000, maxRedirects: 0, trust,
      consume: async response => {
        if (response.statusCode !== 200) throw new Error('下载失败（HTTP ' + response.statusCode + '）');
        const mime = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
        if (mime !== spec.mime || !/^attachment\b/i.test(response.headers['content-disposition'] ?? '')) {
          throw new Error('服务端未返回预期的附件，请检查登录状态');
        }
        const output = createWriteStream(temp, { flags: 'wx', mode: 0o600 });
        await pipeline(response, output);
        if (!response.complete || (!output.bytesWritten && kind !== 'logs')) throw new Error('附件不完整');
      },
    });
    await rename(temp, destination);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}
