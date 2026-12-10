import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';

import { openDatabase } from '../src/storage/db';
import { initSchema } from '../src/storage/schema';
import { encodeSecret } from '../src/storage/secret-codec';
import { SecretKeyError } from '../src/storage/secret-key';
import { assertPortableSecretsDecryptable } from '../src/storage/secret-validation';
import { setSecret } from '../src/storage/secrets';

const keys = [randomBytes(32), randomBytes(32)];

const opened: Array<ReturnType<typeof openDatabase>> = [];

function freshDb() {
  const db = openDatabase(':memory:');
  initSchema(db);
  opened.push(db);
  return db;
}

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

describe('assertPortableSecretsDecryptable', () => {
  it('allows a fresh database without portable secrets', () => {
    const db = freshDb();
    setSecret(db, 'RAW', Buffer.from('legacy-dpapi-or-raw'));
    expect(assertPortableSecretsDecryptable(db, null)).toEqual({
      total: 1,
      portable: 0,
      portableNames: [],
      dpapi: 0,
      dpapiNames: [],
    });
  });

  it('accepts every portable secret encrypted with the configured key', () => {
    const db = freshDb();
    setSecret(db, 'ADMIN', encodeSecret(Buffer.from('admin'), keys[0]));
    setSecret(db, 'SSH', encodeSecret(Buffer.from('ssh'), keys[0]));
    expect(assertPortableSecretsDecryptable(db, keys[0])).toEqual({
      total: 2,
      portable: 2,
      portableNames: ['ADMIN', 'SSH'],
      dpapi: 0,
      dpapiNames: [],
    });
  });

  it('fails instead of creating a new key when portable secrets have no key', () => {
    const db = freshDb();
    setSecret(db, 'ADMIN', encodeSecret(Buffer.from('admin'), keys[0]));
    expect(() => assertPortableSecretsDecryptable(db, null)).toThrow(SecretKeyError);
    expect(() => assertPortableSecretsDecryptable(db, null)).toThrow(/no key is configured/);
  });

  it('refuses Windows DPAPI secrets on a platform that cannot read them', () => {
    const db = freshDb();
    const header = Buffer.from([
      0x01, 0x00, 0x00, 0x00,
      0xd0, 0x8c, 0x9d, 0xdf, 0x01, 0x15, 0xd1, 0x11,
      0x8a, 0x39, 0x00, 0xc0, 0x4f, 0xc2, 0x97, 0xeb,
    ]);
    setSecret(db, 'ADMIN', Buffer.concat([header, Buffer.from('dpapi-payload')]));
    expect(() => assertPortableSecretsDecryptable(db, keys[0], false)).toThrow(
      /Windows DPAPI secret/,
    );
  });

  it('reports the names that a wrong key cannot decrypt', () => {
    const db = freshDb();
    setSecret(db, 'ADMIN', encodeSecret(Buffer.from('admin'), keys[0]));
    setSecret(db, 'SSH', encodeSecret(Buffer.from('ssh'), keys[0]));
    expect(() => assertPortableSecretsDecryptable(db, keys[1])).toThrow(/ADMIN, SSH/);
  });
});