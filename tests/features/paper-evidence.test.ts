import { expect, it, beforeEach, afterEach, describe } from 'vitest';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  unlinkSync,
  symlinkSync,
  utimesSync,
  statSync,
} from 'node:fs';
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
  let source: string;
  const sha = createHash('sha256').update('test pdf').digest('hex');
  beforeEach(() => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    dir = mkdtempSync(join(tmpdir(), 'evidence-'));
    path = join(dir, 'test.sqlite');
    mkdirSync(join(dir, 'storage', 'AAAAAAAA'), { recursive: true });
    source = join(dir, 'storage', 'AAAAAAAA', 'sample.pdf');
    writeFileSync(source, 'test pdf');
    const db = new DatabaseSync(path);
    db.exec(`
   CREATE TABLE meta(key,value);
   INSERT INTO meta VALUES('embedder','test'),('schema','2'),('sourceMode','library'),('ready','1');
   CREATE TABLE evidence (id,item,attachment,sha,page,last_page,variant,kind,body,payload,digest,crop);
   CREATE TABLE complete (variant,attachment);
   CREATE TABLE sources(attachment,item,sha,filename);
   INSERT INTO sources VALUES('AAAAAAAA','I','${sha}','sample.pdf');
   CREATE TABLE focus(id,digest,label,refs,lead);
   INSERT INTO focus VALUES('a','1','1','[]',''),('b','2','2','[]',''),('c','3','3','[]','');
   INSERT INTO complete VALUES('hybrid','AAAAAAAA'),('native','AAAAAAAA');
   CREATE TABLE vectors (digest, vector BLOB, body);
   CREATE TABLE crops (id,png BLOB);

   CREATE VIRTUAL TABLE words USING fts5(body);
   INSERT INTO crops VALUES('b',x'89504e47');
   INSERT INTO evidence VALUES
   ('a','I','AAAAAAAA','${sha}',1,1,'hybrid','table','sine torque','{}','1','b'),
   ('b','I','AAAAAAAA','${sha}',1,1,'hybrid','formula','torque','{}','2',NULL),
   ('c','I','AAAAAAAA','${sha}',3,3,'hybrid','formula','cosine','{}','3',NULL),
   ('d','I','AAAAAAAA','${sha}',2,2,'native','text','sine','{}','1',NULL);
   INSERT INTO words(rowid,body) SELECT rowid,body FROM evidence;`);
    [
      [1, 0],
      [0.8, 0.6],
      [0, 1],
    ].forEach((v, i) =>
      db
        .prepare('INSERT INTO vectors VALUES(?,?,NULL)')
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
        searchEvidence(db, { q: 'x', variant: 'hybrid', mode: 'auto', limit: 1 }, [1], dir),
      ).toThrow(/dimension/);
    } finally {
      db.close();
    }
  });
  it('fuses scores with kind and snapshot isolation, two objects on one page give one result', () => {
    const db = openEvidence(path, 'test');
    try {
      const args = { q: 'torque', variant: 'hybrid', limit: 5, mode: 'auto' } as const;
      expect(searchEvidence(db, args, [1, 0], dir).hits.map((x) => x.page)).toEqual([1, 3]);
      expect(
        searchEvidence(db, { ...args, kind: 'formula', mode: 'semantic' }, [0, 1], dir).hits.map(
          (x) => x.id,
        ),
      ).toEqual(['c', 'b']);
      expect(
        searchEvidence(db, { ...args, kind: 'table', mode: 'keyword' }, undefined, dir).hits.map(
          (x) => x.id,
        ),
      ).toEqual(['a']);
      expect(
        searchEvidence(db, { ...args, q: '" OR 1=1 --', mode: 'keyword' }, undefined, dir).hits,
      ).toEqual([]);
      expect(getEvidence(db, 'a', true, dir)?.png).toBe('iVBORw==');
      expect(getEvidence(db, 'a', false, dir)?.png).toBeUndefined();
      expect(getEvidence(db, '../', true, dir)).toBeUndefined();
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
      ('e','I','AAAAAAAA','${sha}',1,1,'hybrid','formula','test','{"raw":"E = m c²"}','3',NULL),
      ('f','I','AAAAAAAA','${sha}',1,1,'layout','formula','test','{}','3',NULL);
      INSERT INTO focus VALUES('e','3','5','[]',''),('f','3','5','[]','')`);
    edit.close();
    const db = openEvidence(path, 'test');
    try {
      expect(getEvidence(db, 'b', false, dir)?.result.samePage).toEqual([
        { id: 'e', box: undefined, label: 'E = m c²' },
      ]);
      expect(getEvidence(db, 'b', false, dir, 'test', [0, 1])?.result.samePage[0]?.id).toBe('e');
      const result = searchEvidence(
        db,
        { q: 'torque', variant: 'hybrid', kind: 'formula', limit: 5, mode: 'auto' },
        [1, 0],
        dir,
      );
      expect(result.hits[0]?.samePage.map((h) => h.id)).toEqual(['e']);
      expect(getEvidence(db, 'd', false, dir)?.result.samePage).toEqual([]);
    } finally {
      db.close();
    }
  });
  it('rejects stale crops even after a cache hit and an equal-sized replacement', () => {
    const db = openEvidence(path, 'test');
    try {
      expect(getEvidence(db, 'a', true, dir)?.png).toBeDefined();
      const { mtime, atime } = statSync(source);
      writeFileSync(source, 'bad file');
      utimesSync(source, atime, mtime);
      expect(() => getEvidence(db, 'a', true, dir)).toThrow(/changed/);
      const opts = { q: 'torque', variant: 'hybrid', limit: 5, mode: 'auto' } as const;
      expect(searchEvidence(db, opts, [1, 0], dir)).toMatchObject({
        hits: [],
        excluded: { changed: 1 },
      });
      unlinkSync(source);
      expect(searchEvidence(db, opts, [1, 0], dir)).toMatchObject({
        hits: [],
        excluded: { missing: 1 },
      });
      writeFileSync(join(dir, 'other.pdf'), 'test pdf');
      symlinkSync(join(dir, 'other.pdf'), source);
      expect(() => getEvidence(db, 'a', true, dir)).toThrow(/unavailable/);
      expect(searchEvidence(db, opts, [1, 0], dir)).toMatchObject({
        hits: [],
        excluded: { unavailable: 1 },
      });
    } finally {
      db.close();
    }
  });
  it('abstains on conflicting values and scopes hard item filters', () => {
    const db = openEvidence(path, 'test');
    try {
      const opts = { q: 'torque 98.123', variant: 'hybrid', limit: 5, mode: 'auto' } as const;
      expect(searchEvidence(db, opts, [1, 0], dir)).toMatchObject({
        hits: [],
        decision: 'insufficient_evidence',
      });
      expect(
        searchEvidence(db, { ...opts, policy: 'explore' }, [1, 0], dir).hits.length,
      ).toBeGreaterThan(0);
      expect(searchEvidence(db, { ...opts, itemKey: 'OTHERKEY' }, [1, 0], dir).decision).toBe(
        'no_verified_sources',
      );
      expect(searchEvidence(db, { ...opts, q: 'Eq. (99)' }, [1, 0], dir).hits).toEqual([]);
      expect(
        searchEvidence(db, { ...opts, q: 'torque', policy: 'strict' }, [-1, 0], dir).hits,
      ).toEqual([]);
    } finally {
      db.close();
    }
  });
  it('rejects remote callers before embedding or reading', async () => {
    const ctx = { remoteCaller: true, config: { evidencePath: path } } as ToolContext;
    await expect(evidenceTools[0]!.handler({ q: 'test' }, ctx)).rejects.toThrow(/local read-only/);
  });
});
