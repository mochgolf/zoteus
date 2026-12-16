// Optional, single-question research client. A plan requests verification by ID;
// it never turns a locator into evidence or makes the call itself.
export function compareRead(result, request) {
  const { q, itemKey, kind, required, cell } = request;
  const packet = result?.structuredContent;
  const query = packet?.queries?.[0];
  const rows = packet?.candidates;
  if (
    result?.isError ||
    request.view !== 'locate' ||
    request.policy === 'explore' ||
    typeof q !== 'string' ||
    !q.trim() ||
    packet?.queries?.length !== 1 ||
    !Array.isArray(rows) ||
    !Array.isArray(query?.ids) ||
    query.ids.length !== rows.length ||
    new Set(query.ids).size !== rows.length ||
    rows.some(
      (row, i) =>
        query.ids[i] !== row.id ||
        !Number.isFinite(row.score) ||
        (itemKey && itemKey !== row.itemKey) ||
        (kind && kind !== row.kind),
    )
  )
    throw new Error('Expected the ordered result and request for a single location search');

  const usable = (row) => !row.warning && !row.magnitudeOnly;
  const initial = rows.slice(0, 5).filter(usable);
  const first = initial[0];
  if (!first || query.reason === 'topic_conflict') return;
  const near = (row) => first.score - row.score <= 0.095;
  const baseline = initial
    .slice(1, 3)
    .filter((row, i) => (i === 0 ? near(row) : first.score - row.score <= 0.04));
  // Never trade a selected source for another one. A spare slot may expose
  // an alternative on the same physical page, under the original conditions.
  const chosen = [first, ...baseline];
  if (chosen.length < 3 && first.label) {
    const peer = rows.find(
      (row) =>
        usable(row) &&
        row.attachmentKey === first.attachmentKey &&
        row.kind === first.kind &&
        row.page === first.page &&
        row.label &&
        row.label !== first.label &&
        !chosen.includes(row) &&
        near(row),
    );
    if (peer) chosen.push(peer);
  }
  return {
    id: chosen.map((row) => row.id),
    q,
    ...(required ? { required } : {}),
    ...(cell ? { cell } : {}),
    forCitation: true,
  };
}
