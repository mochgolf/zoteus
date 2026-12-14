import { expect, it, beforeEach, afterEach, describe } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import type { ToolContext } from '../../src/registry/registry.js';
import { evidenceTools } from '../../src/tools/paper-evidence.js';
import { searchEvidence, openEvidence, getEvidence } from '../../src/features/search/evidence.js';
import { loadConfig } from '../../src/config.js';
import { selectActiveTools } from '../../src/server.js';
import { nodeSqliteAvailable } from '../../src/features/search/factory.js';

describe.runIf(nodeSqliteAvailable())('offline paper evidence', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    dir = mkdtempSync(join(tmpdir(), 'evidence-'));
    path = join(dir, 'test.sqlite');
    const db = new DatabaseSync(path);
    db.exec(`
   CREATE TABLE meta(key,value);
   INSERT INTO meta VALUES('embedder','test'),('schema','1'),('ready','1');
   CREATE TABLE evidence (id,item,attachment,sha,page,last_page,variant,kind,body,payload,digest,crop);
   CREATE TABLE vectors (digest, vector BLOB);
   CREATE TABLE crops (id,png BLOB);
   CREATE TABLE complete (variant,attachment);
   CREATE VIRTUAL TABLE words USING fts5(body);
   INSERT INTO crops VALUES('b',x'89504e47');
   INSERT INTO evidence VALUES
   ('a','I','A','sha',1,1,'hybrid','table','sine torque','{}','1','b'),
   ('b','I','A','sha',1,1,'hybrid','formula','torque','{}','2',NULL),
   ('c','I','A','sha',3,3,'hybrid','formula','cosine','{}','3',NULL),
   ('d','I','A','sha',2,2,'native','text','sine','{}','1',NULL);
   INSERT INTO words(rowid,body) SELECT rowid,body FROM evidence;`);
    [
      [1, 0],
      [0.8, 0.6],
      [0, 1],
    ].forEach((v, i) =>
      db
        .prepare('INSERT INTO vectors VALUES(?,?)')
        .run(String(i + 1), Buffer.from(Float32Array.from(v).buffer)),
    );
    db.close();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  it('does not expose tools without a local opt-in or with a mutable config', () => {
    const cfg = loadConfig({ ZOTEUS_READ_ONLY: 'true' });
    expect(selectActiveTools(cfg)).not.toContain(evidenceTools[0]);
    expect(selectActiveTools({ ...cfg, evidencePath: path })).toContain(evidenceTools[0]);
    expect(selectActiveTools({ ...cfg, evidencePath: path, readOnly: false })).not.toContain(
      evidenceTools[0],
    );
  });
  it('requires the matching embedder and enforces SQLite read-only', () => {
    expect(() => openEvidence(path, 'other')).toThrow(/incompatible/);
    const db = openEvidence(path, 'test');
    try {
      expect(() => db.exec('DELETE FROM evidence')).toThrow();
      expect(() =>
        searchEvidence(db, { q: 'x', variant: 'hybrid', mode: 'auto', limit: 1 }, [1]),
      ).toThrow(/dimension/);
    } finally {
      db.close();
    }
  });
  it('fuses scores with kind and snapshot isolation, two objects on one page give one result', () => {
    const db = openEvidence(path, 'test');
    try {
      const args = { q: 'torque', variant: 'hybrid', limit: 5, mode: 'auto' } as const;
      expect(searchEvidence(db, args, [1, 0]).map((x) => x.page)).toEqual([1, 3]);
      expect(
        searchEvidence(db, { ...args, kind: 'formula', mode: 'semantic' }, [0, 1]).map((x) => x.id),
      ).toEqual(['c', 'b']);
      expect(
        searchEvidence(db, { ...args, kind: 'table', mode: 'keyword' }).map((x) => x.id),
      ).toEqual(['a']);
      expect(searchEvidence(db, { ...args, q: '" OR 1=1 --', mode: 'keyword' })).toEqual([]);
      expect(getEvidence(db, 'a', true)?.png).toBe('iVBORw==');
      expect(getEvidence(db, 'a', false)?.png).toBeUndefined();
      expect(getEvidence(db, '../', true)).toBeUndefined();
    } finally {
      db.close();
    }
  });
  it('offers only same-page, same-variant peers of the requested type', () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const edit = new DatabaseSync(path);
    edit.exec(`INSERT INTO evidence VALUES
      ('e','I','A','sha',1,1,'hybrid','formula','test','{"raw":"E = m c²"}','3',NULL),
      ('f','I','A','sha',1,1,'layout','formula','test','{}','3',NULL)`);
    edit.close();
    const db = openEvidence(path, 'test');
    try {
      expect(getEvidence(db, 'b', false)?.result.samePage).toEqual([
        { id: 'e', box: undefined, label: 'E = m c²' },
      ]);
      expect(getEvidence(db, 'd', false)?.result.samePage).toEqual([]);
    } finally {
      db.close();
    }
  });
  it('rejects remote callers before embedding or reading', async () => {
    const ctx = { remoteCaller: true, config: { evidencePath: path } } as ToolContext;
    await expect(evidenceTools[0]!.handler({ q: 'test' }, ctx)).rejects.toThrow(/local read-only/);
  });
});
