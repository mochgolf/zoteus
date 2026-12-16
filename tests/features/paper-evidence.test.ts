import { expect, it, beforeEach, afterEach, describe, vi } from 'vitest';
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
import {
  adaptiveSearch,
  searchEvidence,
  openEvidence,
  getEvidence,
} from '../../src/features/search/evidence.js';
import * as adaptive from '../../src/features/search/evidence-adaptive.js';
import { snapshotPassages } from '../../src/features/search/evidence-passages.js';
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
  it.each([
    { scoped: true, weak: true, budget: 12 },
    { scoped: false, weak: false, budget: 12 },
    { scoped: false, weak: true, budget: 48 },
  ])(
    'bounds review work and skips unverified seeds (scoped $scoped, weak $weak)',
    async ({ scoped, weak, budget }) => {
      const { DatabaseSync } = createRequire(import.meta.url)(
        'node:sqlite',
      ) as typeof import('node:sqlite');
      const edit = new DatabaseSync(path);
      for (let i = 0; i < 55; i++) {
        const label = String(i).padStart(2, '0');
        const id = 'fig' + label;
        const name = i < 5 ? 'ambiguous' : 'object ' + label;
        edit
          .prepare(
            "INSERT INTO evidence VALUES (?, 'I','AAAAAAAA',?, 1,1,'hybrid','figure',?,'{}','1',NULL)",
          )
          .run(id, sha, name);
        edit.prepare("INSERT INTO focus VALUES(?,'1',?,'[]','')").run(id, i < 5 ? null : label);
      }
      edit.close();
      const scorer = vi.fn(async (_q: string, texts: string[]) => texts.map(() => 0));
      const mock = vi.spyOn(adaptive, 'evidenceReranker').mockReturnValue(scorer);
      const db = openEvidence(path, 'test');
      try {
        const result = await adaptiveSearch(
          db,
          {
            q: 'a long description of observations in the experiment',
            kind: 'figure',
            variant: 'hybrid',
            mode: 'auto',
            itemKey: scoped ? 'I' : undefined,
            pointers: true,
            limit: 5,
          },
          weak ? [0.28, 0.96] : [1, 0],
          dir,
        );
        expect(scorer.mock.calls[0]?.[1]).toHaveLength(budget);
        expect(scorer.mock.calls[0]?.[1]).not.toContain('ambiguous');
        expect(result.leads?.[0]).toMatchObject({ id: 'fig05', reranked: true });
        expect(result.gap).toBe(weak ? 'low_confidence' : 'competing_objects');
      } finally {
        mock.mockRestore();
        db.close();
      }
    },
  );
  it('keeps a cross-page disagreement visible and avoids reviewing a clear formula', async () => {
    const db = openEvidence(path, 'test');
    const scorer = vi.fn(async () => [0, 4]);
    const mock = vi.spyOn(adaptive, 'evidenceReranker').mockReturnValue(scorer);
    const opts = {
      itemKey: 'I',
      kind: 'formula',
      variant: 'hybrid',
      mode: 'auto',
      q: 'a long description of observations in the experiment',
      pointers: true,
      limit: 2,
    } as const;
    try {
      const clear = await adaptiveSearch(db, opts, [0, 1], dir);
      expect(clear.leads?.[0]?.id).toBe('c');
      expect(scorer).not.toHaveBeenCalled();
      const disputed = await adaptiveSearch(db, opts, [0.46, 0.888], dir);
      expect(disputed.hits[0]?.id).toBe('b');
      expect(disputed.leads?.[0]?.id).toBe('c');
      const initial = searchEvidence(db, opts, [0.46, 0.888], dir);
      expect(disputed.leads?.map((x) => x.score)).toEqual(initial.leads?.map((x) => x.score));
      expect(disputed.leads?.map((x) => x.initialScore)).toEqual(
        initial.leads?.map((x) => x.score).reverse(),
      );
      expect(disputed.gap).toBe('competing_objects');
      expect(scorer).toHaveBeenCalledOnce();
      const explicit = await adaptiveSearch(db, { ...opts, rerank: true }, [0.46, 0.888], dir);
      expect(explicit.leads).toEqual(disputed.leads);
      const disabled = await adaptiveSearch(db, { ...opts, rerank: false }, [0.46, 0.888], dir);
      expect(disabled.leads).toEqual(initial.leads);
      expect(scorer).toHaveBeenCalledTimes(2);
    } finally {
      mock.mockRestore();
      db.close();
    }
  });
  it.each(['figure', 'table'] as const)(
    'compares %s objects beyond the first six without promoting context to evidence',
    async (kind) => {
      const { DatabaseSync } = createRequire(import.meta.url)(
        'node:sqlite',
      ) as typeof import('node:sqlite');
      const edit = new DatabaseSync(path);
      mkdirSync(join(dir, 'storage', 'BBBBBBBB'));
      writeFileSync(join(dir, 'storage', 'BBBBBBBB', 'sample.pdf'), 'test pdf');
      edit.exec(`INSERT INTO sources VALUES('BBBBBBBB','J','${sha}','sample.pdf');
      INSERT INTO complete VALUES('hybrid','BBBBBBBB');
      INSERT INTO meta VALUES('grounding','1'),('heading/BBBBBBBB','Topic');
      CREATE TABLE anchors(id,digest);`);
      for (let i = 1; i <= 7; i++) {
        const id = 'f' + i;
        const caption = 'Subject ' + i;
        edit
          .prepare("INSERT INTO evidence VALUES (?, 'J','BBBBBBBB',?, 1,1,'hybrid',?,?,?,?,'b')")
          .run(id, sha, kind, caption, JSON.stringify({ caption }), id);
        edit.prepare("INSERT INTO focus VALUES(?,?,?,'[]','')").run(id, id, String(i));
        edit.prepare('INSERT INTO anchors VALUES(?,?)').run(id, id);
        edit
          .prepare('INSERT INTO vectors VALUES(?,?,?)')
          .run(id, Buffer.from(Float32Array.from([1, 0]).buffer), caption);
      }
      edit.close();
      const db = openEvidence(path, 'test');
      const scorer = vi.fn(async (_q: string, texts: string[]) =>
        texts.map((text) => (text === 'Topic Subject 7' ? 3 : 0)),
      );
      const mock = vi.spyOn(adaptive, 'evidenceReranker').mockReturnValue(scorer);
      const opts = {
        q: 'a long description of observations in the experiment',
        kind,
        variant: 'hybrid',
        mode: 'auto',
        itemKey: kind === 'figure' ? 'J' : undefined,
        pointers: true,
        limit: 2,
      } as const;
      try {
        // The unscoped weak table query starts with a different paper.
        const vector = kind === 'figure' ? [1, 0] : [0.28, 0.96];
        const result = await adaptiveSearch(db, opts, vector, dir);
        expect(scorer.mock.calls[0]?.[1]).toHaveLength(kind === 'figure' ? 7 : 8);
        expect(result.leads?.[0]).toMatchObject({ id: 'f7', caption: 'Subject 7', reranked: true });
        expect(result.gap).toBe(kind === 'figure' ? 'competing_objects' : 'low_confidence');
        if (kind === 'table') expect(result.hits).toHaveLength(0);
        const filtered = await adaptiveSearch(db, { ...opts, required: ['Topic'] }, vector, dir);
        expect(filtered.leads).toHaveLength(0);
        expect(scorer).toHaveBeenCalledOnce();
      } finally {
        mock.mockRestore();
        db.close();
      }
    },
  );
  it('looks up a unique object address even without lexical or semantic support', () => {
    const db = openEvidence(path, 'test');
    try {
      const opts = {
        itemKey: 'I',
        q: '公式二',
        variant: 'hybrid',
        mode: 'keyword',
        limit: 3,
      } as const;
      expect(searchEvidence(db, opts, undefined, dir).hits[0]).toMatchObject({
        id: 'b',
        route: 'unique_label',
      });
      expect(searchEvidence(db, { ...opts, required: ['absent'] }, undefined, dir).hits).toEqual(
        [],
      );
      expect(searchEvidence(db, { ...opts, q: '图2' }, undefined, dir).hits).toEqual([]);
    } finally {
      db.close();
    }
  });
  it('warns on competing figure captions and withholds the item under strict policy', () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const edit = new DatabaseSync(path);
    edit.exec(`INSERT INTO evidence VALUES
      ('g','I','AAAAAAAA','${sha}',1,1,'hybrid','figure','Fig. 5: group one. Fig. 6: group two.', '{"caption":"Fig. 5: group one."}','3',NULL);
      INSERT INTO focus VALUES('g','3','5','[]','')`);
    edit.close();
    const db = openEvidence(path, 'test');
    try {
      const opts = {
        itemKey: 'I',
        q: '图5',
        variant: 'hybrid',
        mode: 'keyword',
        limit: 1,
      } as const;
      const expected = { parseStatus: 'needs_review', citationWarning: { labels: ['5', '6'] } };
      expect(getEvidence(db, 'g', false, dir)?.result).toMatchObject(expected);
      expect(searchEvidence(db, opts, undefined, dir).hits[0]).toMatchObject(expected);
      expect(searchEvidence(db, { ...opts, policy: 'strict' }, undefined, dir).hits).toHaveLength(
        0,
      );
    } finally {
      db.close();
    }
  });
  it('retrieves an indexed passage on a cross-language lexical miss and preserves offsets', async () => {
    const ctx = {
      config: {
        evidencePath: path,
        local: 'on',
        readOnly: true,
        embeddings: 'local',
        zoteroDataDir: dir,
      },
      search: { embedderConfigured: 'local', embedderId: 'test', embed: async () => [[1, 0]] },
    } as unknown as ToolContext;
    const hits = await snapshotPassages(ctx, 'I', 'AAAAAAAA', '   sine', '正弦波', 3);
    expect(hits?.[0]).toMatchObject({
      page: 2,
      lastPage: 2,
      pageStatus: 'exact',
      text: 'sine',
      charStart: 3,
      charEnd: 7,
      vectorRank: 1,
    });
    expect(await snapshotPassages(ctx, 'I', 'BBBBBBBB', 'sine', 'test', 3)).toBeUndefined();
    await expect(snapshotPassages(ctx, 'I', 'AAAAAAAA', 'changed', 'test', 3)).rejects.toThrow(
      /align/,
    );
  });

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
  const context = () =>
    ({
      config: {
        local: 'on',
        readOnly: true,
        evidencePath: path,
        zoteroDataDir: dir,
        embeddings: 'local',
      },
      search: { embedderConfigured: 'local', embedderId: 'test', embed: async () => [[1, 0]] },
    }) as unknown as ToolContext;
  it('retains the original frontier if same-page comparison cannot settle the primary', () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const writer = new DatabaseSync(path);
    writer.exec("UPDATE evidence SET page=1,last_page=1 WHERE id='c'");
    writer.close();
    const db = openEvidence(path, 'test');
    const opts = {
      q: 'motion',
      variant: 'hybrid',
      kind: 'formula',
      mode: 'auto',
      pointers: true,
      limit: 2,
    } as const;
    try {
      const query = [0.35, 0.65];
      const basic = searchEvidence(db, opts, query, dir);
      expect(basic.hits[0]?.id).toBe('b');
      const order = (result: typeof basic) => result.leads?.map((x) => [x.id, x.score]);
      const compare = (weight: number) =>
        searchEvidence(
          db,
          opts,
          query,
          dir,
          undefined,
          new Map([
            ['b', weight],
            ['c', weight + 0.01],
          ]),
        );
      for (const weight of [0.01, 0.16]) {
        const reviewed = compare(weight);
        expect(reviewed.gap).toBe('competing_objects');
        expect(order(reviewed)).toEqual(order(basic));
      }
      expect(
        searchEvidence(
          db,
          { ...opts, limit: 1 },
          query,
          dir,
          undefined,
          new Map([
            ['b', 0.15],
            ['c', 0.16],
          ]),
        ).gap,
      ).toBe('competing_objects');
      const changed = searchEvidence(
        db,
        opts,
        query,
        dir,
        undefined,
        new Map([
          ['b', 0],
          ['c', 0.17],
        ]),
      );
      expect(changed.leads?.[0]?.id).toBe('c');
      expect(changed.gap).toBe('competing_objects');
    } finally {
      db.close();
    }
  });
  it('keeps a restarted label ambiguous for number-only searches, but exposes the verified physical section by ID', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const writer = new DatabaseSync(path);
    const obj = (section: string) =>
      JSON.stringify({
        caption: 'Table 1. Results',
        box: [1, 24, 91, 88],
        geometry: {
          state: 'aligned',
          source: 'caption',
          captionBox: [1, 2, 91, 20],
          duplicateLabel: true,
          numbering: { section, appendixPage: 4 },
        },
      });
    writer.prepare("UPDATE evidence SET payload=? WHERE id='a'").run(obj('main'));
    writer
      .prepare(
        "INSERT INTO evidence VALUES ('appendix','I','AAAAAAAA',?,4,4,'hybrid','table','sine torque',?,'3',NULL)",
      )
      .run(sha, obj('appendix'));
    writer.exec("INSERT INTO focus VALUES('appendix','3','1','[]','')");
    writer.close();
    const query = { q: 'Table 1', kind: 'table', view: 'evidence' };
    const numbered = await evidenceTools[0]!.handler(query, context());
    expect(numbered.structuredContent).toMatchObject({
      evidence: [],
      candidates: [{ warning: 'duplicate_label' }, { warning: 'duplicate_label' }],
    });
    const read = await evidenceTools[1]!.handler(
      { id: ['a'], forCitation: true, q: 'Table 1', fields: ['caption'] },
      context(),
    );
    expect(read.structuredContent).toMatchObject({
      evidence: [],
      gaps: [{ reason: 'duplicate_label' }],
    });
    const found = await evidenceTools[0]!.handler(
      { ...query, q: 'sine torque', fields: ['caption'] },
      context(),
    );
    expect(found.structuredContent).toMatchObject({
      evidence: [{ id: 'a', page: 1, numbering: { section: 'main', appendixPage: 4 } }],
    });
  });
  it('exposes low-confidence alternatives without changing legacy abstention', async () => {
    const r = await evidenceTools[0]!.handler(
      { q: 'torque 98.123', kind: 'formula', view: 'evidence' },
      context(),
    );
    expect(r.structuredContent).toMatchObject({
      candidatesCitable: false,
      queries: [{ state: 'candidate', reason: 'low_confidence' }],
      evidence: [],
    });
    expect(r.structuredContent?.candidates).toMatchObject([
      { lowConfidence: true },
      { lowConfidence: true },
    ]);
  });
  it('retains pre-filter rank without giving a literal match the topic of another object', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const edit = new DatabaseSync(path);
    edit.exec(`UPDATE evidence SET kind='figure' WHERE id IN ('a','b');
      UPDATE evidence SET payload='{"caption":"Blue dot"}' WHERE id='b'`);
    edit.close();
    const q = 'a long description of observations in the experiment including blue';
    const args = { kind: 'figure', itemKey: 'I', view: 'evidence', fields: ['caption'] };
    const find = async (question: string | string[]) =>
      (await evidenceTools[0]!.handler({ ...args, q: question }, context())).structuredContent;
    expect(await find(q)).toMatchObject({
      candidates: [{ id: 'b', topicRank: 2, lowConfidence: true, warning: 'topic_conflict' }],
      queries: [{ reason: 'topic_conflict' }],
      evidence: [],
    });
    for (const questions of [
      [q, 'Fig. 2'],
      ['Fig. 2', q],
    ]) {
      const out = await find(questions);
      const routes = out?.queries as object[];
      expect(routes[questions.indexOf(q)]).toMatchObject({
        reason: 'topic_conflict',
        matches: [{ topicRank: 2, warning: 'topic_conflict' }],
      });
      expect(routes[questions.indexOf('Fig. 2')]).toMatchObject({ selected: 'b' });
      const lead = (out?.candidates as object[])[0];
      expect(lead).not.toHaveProperty('topicRank');
      expect(lead).not.toHaveProperty('warning');
      expect(out?.evidence).toMatchObject([{ id: 'b', caption: 'Blue dot' }]);
    }
  });
  it('a verified ID cannot bypass a conflicting subject and literal in the same paper', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const edit = new DatabaseSync(path);
    edit.exec(`UPDATE evidence SET kind='figure' WHERE id IN ('a','b');
      UPDATE evidence SET payload='{"caption":"Blue dot"}' WHERE id='b'`);
    edit.close();
    const q = 'a long description of observations in the experiment';
    const read = async (question: string) =>
      (
        await evidenceTools[1]!.handler(
          { id: ['b'], q: question, required: ['blue'], forCitation: true, fields: ['caption'] },
          context(),
        )
      ).structuredContent;
    expect(await read(q)).toMatchObject({ evidence: [], gaps: [{ reason: 'topic_conflict' }] });
    expect(await read('Fig. 2')).toMatchObject({
      evidence: [{ id: 'b', verification: { required: [{ term: 'blue', displayed: true }] } }],
    });
    expect(await read('Fig. 1')).toMatchObject({
      evidence: [],
      gaps: [{ reason: 'address_mismatch' }],
    });
  });
  it('does not lend a qualified first result to a different ID with the same term', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const edit = new DatabaseSync(path);
    edit.exec(
      "UPDATE evidence SET kind='figure',payload='{\"caption\":\"Blue dot\"}' WHERE id IN ('a','b')",
    );
    edit.close();
    const request = {
      q: 'a long description of observations in the experiment',
      required: ['blue'],
    };
    const find = await evidenceTools[0]!.handler(
      { ...request, kind: 'figure', view: 'locate' },
      context(),
    );
    expect(find.structuredContent?.candidates).toMatchObject([
      { id: 'a' },
      { id: 'b', warning: 'topic_conflict' },
    ]);
    const read = await evidenceTools[1]!.handler(
      { ...request, id: ['b', 'a'], forCitation: true, fields: ['caption'] },
      context(),
    );
    expect(read.structuredContent).toMatchObject({
      evidence: [{ id: 'a' }],
      gaps: [{ id: 'b', reason: 'topic_conflict' }],
    });
  });
  it('distinguishes an unindexed child from a conflicting parent when reading a figure', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const edit = new DatabaseSync(path);
    const set = edit.prepare("UPDATE evidence SET kind='figure', payload=? WHERE id='a'");
    const figure = { caption: 'Measurements', box: [0, 0, 100, 60] };
    set.run(JSON.stringify(figure));
    const read = async (q: string) =>
      (
        await evidenceTools[1]!.handler(
          {
            id: ['a'],
            q,
            detailQuery: '请读子图 C 的横轴',
            fields: ['caption'],
            forCitation: true,
          },
          context(),
        )
      ).structuredContent;
    expect(await read('图 I')).toMatchObject({
      evidence: [],
      gaps: [{ reason: 'unmet_conditions' }],
    });
    set.run(
      JSON.stringify({
        ...figure,
        parts: [{ name: 'c', box: [0, 0, 50, 60], text: '(c) duration' }],
      }),
    );
    edit.close();
    expect(await read('图 I')).toMatchObject({
      evidence: [{ id: 'a', verification: { panel: 'c' } }],
    });
    expect(await read('图 V')).toMatchObject({
      evidence: [],
      gaps: [{ reason: 'address_mismatch' }],
    });
  });
  it('returns a verified preview above the render limit only for an implicit full crop', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const bytes = Buffer.alloc(20 * 1024 * 1024 + 1);
    const digest = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(source, bytes);
    const edit = new DatabaseSync(path);
    edit.prepare('UPDATE sources SET sha=?').run(digest);
    edit.prepare('UPDATE evidence SET sha=?').run(digest);
    edit
      .prepare("UPDATE evidence SET payload=? WHERE id='a'")
      .run(JSON.stringify({ box: [0, 0, 50, 30], caption: 'Table 1' }));
    edit.close();
    const read = async (opts: object) =>
      (
        await evidenceTools[1]!.handler(
          { id: ['a'], fields: ['image'], quality: 'auto', ...opts },
          context(),
        )
      ).structuredContent;
    expect(await read({})).toMatchObject({ evidence: [{ id: 'a', mode: 'preview', image: 1 }] });
    for (const opts of [{ quality: 'high' }, { region: [0, 0, 0.5, 0.5] }]) {
      expect(await read(opts)).toMatchObject({
        evidence: [],
        gaps: [{ id: 'a', reason: 'read_failed' }],
      });
    }
    writeFileSync(source, 'replacement');
    expect(await read({})).toMatchObject({ evidence: [] });
  });
  it('checks one physical subject for mixed descriptions and numbers on both tool paths', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const edit = new DatabaseSync(path);
    const put = edit.prepare('update evidence set page=1,last_page=1,payload=? where id=?');
    put.run(JSON.stringify({ latex: 'M=∇·v' }), 'b');
    put.run(JSON.stringify({ latex: 'N=∇v' }), 'c');
    edit.close();
    const read = async (id: string, q: string, detailQuery?: string) =>
      (
        await evidenceTools[1]!.handler(
          { id: [id], q, detailQuery, forCitation: true, fields: ['content'] },
          context(),
        )
      ).structuredContent;
    const topic = 'divergence of the moving field';
    expect(await read('b', topic, 'Eq. 2')).toMatchObject({ evidence: [{ id: 'b' }] });
    expect(await read('c', topic, 'Eq. 3')).toMatchObject({
      evidence: [],
      gaps: [{ reason: 'formula_identity_unresolved' }],
    });
    expect(await read('b', topic, 'Eq. 2 and Eq. 3')).toMatchObject({
      gaps: [{ reason: 'address_mismatch' }],
    });
    expect(
      await read('c', 'Eq. 3', 'Which coefficient appears in the expression on the right?'),
    ).toMatchObject({ evidence: [{ id: 'c' }] });
    expect(await read('c', 'Eq. 3')).toMatchObject({ evidence: [{ id: 'c' }] });
    const batch = await evidenceTools[0]!.handler(
      {
        kind: 'formula',
        itemKey: 'I',
        q: ['Eq. 3 ' + topic, 'Eq. 3'],
        view: 'evidence',
        fields: ['content'],
      },
      context(),
    );
    expect(batch.structuredContent).toMatchObject({
      queries: [{ reason: 'topic_conflict' }, { selected: 'c' }],
      evidence: [{ id: 'c' }],
    });
  });
  it('keeps an explicit opt-out in the address-free topic check', async () => {
    const scorer = vi.fn(async () => [0, 3]);
    const mock = vi.spyOn(adaptive, 'evidenceReranker').mockReturnValue(scorer);
    const ctx = context();
    ctx.search.embed = async () => [[0.46, 0.888]];
    try {
      const result = await evidenceTools[0]!.handler(
        {
          q: 'Eq. 2 a long description of observations in the experiment',
          kind: 'formula',
          itemKey: 'I',
          view: 'evidence',
          rerank: false,
        },
        ctx,
      );
      expect(result.isError).toBeFalsy();
      expect(scorer).not.toHaveBeenCalled();
      const mixed = await evidenceTools[0]!.handler(
        { q: 'Eq. 2 Eq. 3', kind: 'formula', itemKey: 'I', view: 'evidence' },
        ctx,
      );
      expect(mixed.isError).toBeTruthy();
    } finally {
      mock.mockRestore();
    }
  });
  it('detects a wider crop containing a second labelled equation without rejecting the inner line', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const edit = new DatabaseSync(path);
    const put = edit.prepare('update evidence set page=1,last_page=1,payload=? where id=?');
    put.run(JSON.stringify({ box: [1, 1, 40, 40], latex: 'a=b' }), 'b');
    put.run(JSON.stringify({ box: [2, 21, 40, 39], latex: 'c=d' }), 'c');
    edit.close();
    const result = await evidenceTools[1]!.handler(
      { id: ['b', 'c'], forCitation: true, fields: ['content'] },
      context(),
    );
    expect(result.structuredContent).toMatchObject({
      evidence: [{ id: 'c' }],
      gaps: [{ id: 'b', reason: 'shared_formula_display' }],
    });
  });
  it('keeps formula support local to each question in a shared candidate list', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const edit = new DatabaseSync(path);
    edit
      .prepare("UPDATE evidence SET payload=? WHERE id='b'")
      .run(JSON.stringify({ latex: 'b=\\sum_i y_i' }));
    edit.close();
    for (const q of [
      ['sum of the elements', 'integral of the elements'],
      ['integral of the elements', 'sum of the elements'],
    ]) {
      const out = (
        await evidenceTools[0]!.handler({ q, kind: 'formula', view: 'locate' }, context())
      ).structuredContent!;
      const rows = out.candidates as { id: string }[];
      const row = rows.find((v) => v.id === 'b');
      expect(row).toBeDefined();
      for (const field of ['matchingOperations', 'nominated', 'initialScore'])
        expect(row).not.toHaveProperty(field);
      const queries = out.queries as {
        ids: string[];
        matches: { matchingOperations?: string[] }[];
      }[];
      for (const [i, query] of queries.entries()) {
        const match = query.matches[query.ids.indexOf('b')]!;
        expect(match.matchingOperations).toEqual(q[i]!.startsWith('sum') ? ['sum'] : undefined);
      }
    }
  });
  it('distinguishes missing, unindexed and rejected sources', async () => {
    const find = async (args: object) =>
      (await evidenceTools[0]!.handler({ q: 'sine', view: 'locate', ...args }, context()))
        .structuredContent;
    expect(await find({ itemKey: 'NOTFOUND' })).toMatchObject({
      queries: [{ reason: 'not_indexed' }],
    });
    expect(await find({ kind: 'figure' })).toMatchObject({
      queries: [{ reason: 'no_parsed_objects' }],
    });
    expect(await find({ kind: 'table', required: ['sine'] })).toMatchObject({
      queries: [{ reason: 'conditions_not_met' }],
      candidates: [],
    });
    unlinkSync(source);
    expect(await find({})).toMatchObject({ queries: [{ reason: 'source_unverified' }] });
    const r = await evidenceTools[1]!.handler({ id: ['a', 'a'] }, context());
    expect(r.structuredContent).toMatchObject({
      evidence: [],
      gaps: [{ reason: 'source_unverified' }],
    });
  });
  it('shares one unique read across equivalent addresses and blocks conflicting citations', async () => {
    const r = await evidenceTools[0]!.handler(
      { q: ['Table 1', '表1'], itemKey: 'I', view: 'evidence', fields: ['image'] },
      context(),
    );
    expect(r.structuredContent).toMatchObject({
      queries: [{ selected: 'a' }, { selected: 'a' }],
      evidence: [{ id: 'a', image: 1 }],
    });
    expect(r.content.filter((x) => x.type === 'image')).toHaveLength(1);
    const wrong = await evidenceTools[1]!.handler({ id: ['a'], q: 'Table 2' }, context());
    expect(wrong.structuredContent).toMatchObject({
      gaps: [{ reason: 'address_mismatch' }],
      evidence: [],
    });
    const req = await evidenceTools[1]!.handler({ id: ['a'], required: ['sine'] }, context());
    expect(req.structuredContent).toMatchObject({
      gaps: [{ reason: 'unmet_conditions' }],
      evidence: [],
    });
  });
  it('supports multiple same-page pointers with independent mandatory-term checks', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const edit = new DatabaseSync(path);
    edit.exec(`INSERT INTO evidence VALUES ('p','I','AAAAAAAA','${sha}',1,1,'hybrid','table','local','{"caption":"inside"}','1','b');
    INSERT INTO focus VALUES('p','1','7','[]','');
    UPDATE evidence SET payload='{"caption":"inside"}' WHERE id='a'`);
    edit.close();
    const db = openEvidence(path, 'test');
    try {
      const r = searchEvidence(
        db,
        {
          q: 'sine',
          variant: 'hybrid',
          limit: 3,
          mode: 'auto',
          pointers: true,
          required: ['inside'],
        },
        [1, 0],
        dir,
      );
      expect(r.hits).toHaveLength(1);
      expect(r.leads?.map((h) => h.id)).toEqual(['a', 'p']);
    } finally {
      db.close();
    }
  });
  it('shares data without merging two independent panel requirements and blocks a sibling read', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const edit = new DatabaseSync(path);
    const d = {
      box: [0, 0, 100, 60],
      caption: 'Figure 1. Velocity',
      parts: [
        { name: 'a', box: [0, 0, 50, 60], text: '(a) red' },
        { name: 'b', box: [50, 0, 100, 60], text: '(b) blue' },
      ],
    };
    edit.prepare("UPDATE evidence SET kind='figure',payload=? WHERE id='a'").run(JSON.stringify(d));
    edit.close();
    const out = await evidenceTools[0]!.handler(
      {
        q: ['Figure 1 must contain red', '图1 必须包含 blue', 'Figure 1 must include yellow'],
        itemKey: 'I',
        view: 'evidence',
        fields: ['caption'],
      },
      context(),
    );
    expect(out.structuredContent).toMatchObject({
      queries: [
        { selected: 'a', verification: { required: [{ term: 'red', displayed: true }] } },
        { selected: 'a', verification: { required: [{ term: 'blue', displayed: true }] } },
        { reason: 'conditions_not_met' },
      ],
      evidence: [{ id: 'a', panelCaptions: [{ name: 'a' }, { name: 'b' }] }],
    });
    const read = async (args: object) =>
      (
        await evidenceTools[1]!.handler(
          { id: 'a', fields: ['caption'], panel: 'b', ...args },
          context(),
        )
      ).structuredContent;
    expect(await read({ required: ['blue'] })).toMatchObject({
      evidence: [{ panel: 'b', panelCaptions: [{ name: 'b' }] }],
    });
    expect(await read({ required: ['red'] })).toMatchObject({
      evidence: [],
      gaps: [{ reason: 'unmet_conditions' }],
    });
    expect(await read({ detailQuery: 'panel (a)' })).toMatchObject({
      evidence: [],
      gaps: [{ reason: 'address_mismatch' }],
    });
    expect(
      await read({ panel: undefined, detailQuery: '子图 b', required: ['red'] }),
    ).toMatchObject({ evidence: [], gaps: [{ reason: 'unmet_conditions' }] });
    expect(await read({ panel: undefined, detailQuery: '右图' })).toMatchObject({
      evidence: [{ panelCaptions: [{ name: 'a' }, { name: 'b' }] }],
    });
  });
  it('withholds a physical caption assigned to separate tables even when numbers differ', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)(
      'node:sqlite',
    ) as typeof import('node:sqlite');
    const edit = new DatabaseSync(path);
    const assign = (id: string, y: number, cap: number, parentId?: string) => {
      edit.prepare("UPDATE evidence SET kind='table',payload=? WHERE id=?").run(
        JSON.stringify({
          caption: 'same text',
          box: [0, y, 100, y + 20],
          geometry: { state: 'aligned', captionBox: [0, cap, 100, cap + 8], parentId },
        }),
        id,
      );
    };
    const read = async () =>
      (await evidenceTools[1]!.handler({ id: ['a', 'b'], fields: ['caption'] }, context()))
        .structuredContent;
    try {
      assign('a', 0, 22);
      assign('b', 35, 22);
      expect(await read()).toMatchObject({
        evidence: [],
        gaps: [{ reason: 'shared_caption' }, { reason: 'shared_caption' }],
      });
      const locate = await evidenceTools[0]!.handler(
        { q: 'Table 1', itemKey: 'I', view: 'locate' },
        context(),
      );
      expect(locate.structuredContent?.candidates).toMatchObject([{ warning: 'shared_caption' }]);
      assign('b', 35, 60);
      expect((await read())?.evidence).toHaveLength(2);
      assign('a', 0, 22, 'one');
      assign('b', 35, 22, 'one');
      expect((await read())?.evidence).toHaveLength(2);
    } finally {
      edit.close();
    }
  });
});
