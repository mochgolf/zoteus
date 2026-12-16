// A short-lived cache for one research session over an immutable, caller-pinned
// snapshot. The server's legacy held:[id] is a skip request, never a receipt.
import { finalEvidence } from './final-evidence.mjs';

function complete(row, field) {
  if (!row || row.missing?.length || row.truncated?.length || row.imageOmitted) return false;
  if (field === 'headers') return !!row.table?.inferredHeaders?.length;
  if (field === 'units') return !!row.table?.possibleUnits?.length;
  if (field === 'content' && row.table) return !!row.table.rows?.length;
  return row[field] !== undefined;
}
function cost(row) {
  return ['caption', 'panelCaptions', 'content', 'table', 'references', 'notes', 'context'].reduce(
    (n, k) => n + (JSON.stringify(row[k])?.length ?? 0),
    0,
  );
}
function identity(row) {
  return JSON.stringify([
    row.id,
    row.itemKey,
    row.attachmentKey,
    row.sha256,
    row.page,
    row.box,
    row.bodyBox,
    row.numberBox,
    row.label,
    row.kind,
  ]);
}

// A fresh scope (question, terms, target, row or column selection, resolution)
// cannot inherit a verification decision from another one.
export function incrementalReader(fetch) {
  const cache = new Map();
  return async function read(snapshot, request) {
    const { id, fields, reread, held, ...scope } = request;
    if (
      !/^[0-9a-f]{64}$/.test(snapshot) ||
      !/^[0-9a-f]{32}$/.test(id) ||
      Array.isArray(id) ||
      !fields?.length ||
      held !== undefined ||
      scope.pdf
    )
      throw new Error('Expected a pinned compact single-object request');
    const key = JSON.stringify([snapshot, id, scope]);
    const previous = cache.get(key);
    if (reread) cache.delete(key);
    let base = !reread && previous?.fields.every((f) => fields.includes(f)) ? previous : undefined;
    let parentOnly = false;
    if (
      !base &&
      !reread &&
      scope.panel &&
      !scope.required &&
      !scope.cell &&
      !scope.q &&
      !scope.detailQuery &&
      fields.includes('caption')
    ) {
      const parent = { ...scope };
      delete parent.panel;
      base = cache.get(JSON.stringify([snapshot, id, parent]));
      if (!base?.result.structuredContent.evidence[0]?.caption) base = undefined;
      parentOnly = !!base;
    }
    const before = base?.result.structuredContent.evidence[0];
    let missing = fields.filter((f) => (parentOnly ? f !== 'caption' : !complete(before, f)));
    if (parentOnly) missing = [...new Set([...missing, 'panelCaptions'])];
    if (!missing.length) return structuredClone(base.result);
    const left =
      (scope.budget ?? 6000) -
      (before ? cost(parentOnly ? { caption: before.caption } : before) : 0);
    // A cell path needs one complete projection. A smaller request or a prior
    // truncation must not acquire stronger citation rights from a cached ID.
    if (!before || left < 128 || before.verification?.supportOmitted || before.verification?.cell) {
      base = undefined;
      missing = fields;
    }
    const next = await fetch({ ...request, fields: missing, ...(base ? { budget: left } : {}) });
    if (next.isError || !next.structuredContent?.evidence?.length) {
      cache.delete(key);
      return next;
    }
    finalEvidence(next);
    const data = structuredClone(next.structuredContent);
    const [row] = data.evidence;
    if (
      data.evidence.length !== 1 ||
      row.id !== id ||
      row.panel !== scope.panel ||
      (before && identity(before) !== identity(row))
    )
      throw new Error('Changed source or selection');
    let images = next.content.filter((p) => p.type === 'image');
    if (base) {
      if (parentOnly) row.caption = before.caption;
      else {
        if (before.image !== undefined)
          images = base.result.content.filter((p) => p.type === 'image');
        data.evidence[0] = { ...before, ...row };
        if (before.table && row.table) data.evidence[0].table = { ...before.table, ...row.table };
        // Reuse only a fully displayed check in the same scope and retain
        // the fields that supplied it. Never combine partial cell proofs.
        if (
          row.verification?.supportOmitted &&
          before.verification?.status === 'constraints_matched'
        )
          data.evidence[0].verification = before.verification;
      }
    }
    const combined = data.evidence[0];
    if (cost(combined) > (scope.budget ?? 6000)) throw new Error('Combined read exceeds budget');
    const result = {
      structuredContent: data,
      content: [{ type: 'text', text: JSON.stringify(data) }, ...images],
    };
    finalEvidence(result);
    if (fields.every((f) => complete(combined, f))) {
      if (cache.size >= 128) cache.delete(cache.keys().next().value);
      cache.set(key, structuredClone({ fields, result }));
    }
    return result;
  };
}
