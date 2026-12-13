import { describe, expect, it } from 'vitest';
import { terminalFrames } from '../src/main/terminal';
import { decodeChunk } from '../src/renderer/terminal-data';

describe('terminal stream framing', () => {
  it('extracts data frames and keeps the trailing partial frame', () => {
    const { chunks, rest } = terminalFrames('data: aGVsbG8=\n\ndata: d29ybGQ=\n\ndata: cGF');
    expect(chunks).toEqual(['aGVsbG8=', 'd29ybGQ=']);
    expect(rest).toBe('data: cGF');
  });

  it('ignores keepalive comments', () => {
    const { chunks, rest } = terminalFrames(': keepalive\n\ndata: eA==\n\n');
    expect(chunks).toEqual(['eA==']);
    expect(rest).toBe('');
  });
});

describe('terminal output decoding', () => {
  it('decodes base64 chunks into bytes', () => {
    expect([...decodeChunk('aGk=')]).toEqual([104, 105]);
  });
});
