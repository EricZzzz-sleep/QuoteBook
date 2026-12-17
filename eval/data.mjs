import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const LABELS = ['supports', 'contrasts', 'nuances', 'theme', 'unrelated'];
export const HUMAN_LABELS = fileURLToPath(new URL('./data/human-labels.json', import.meta.url));
const file = name => fileURLToPath(new URL(`./data/${name}.jsonl`, import.meta.url));
const rows = name => readFileSync(file(name), 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));

export function loadHumanLabels() {
  return existsSync(HUMAN_LABELS) ? JSON.parse(readFileSync(HUMAN_LABELS, 'utf8')) : {};
}

export function loadData() {
  const passages = rows('passages').map(p => ({ kind: 'manual', note: '', tags: [], ...p }));
  const queries = rows('queries');
  const human = loadHumanLabels();
  const pairs = rows('pairs').map(p => ({ ...p, human: human[p.id] || null, label: human[p.id] || p.draftLabel }));
  const problems = [];
  const ids = new Set(passages.map(p => p.id));
  for (const [name, list] of Object.entries({ passages, queries, pairs })) {
    if (new Set(list.map(r => r.id)).size !== list.length) problems.push(`${name}: duplicate id`);
    for (const r of list) if (name !== 'passages' && !['dev', 'test'].includes(r.split)) problems.push(`${name}/${r.id}: bad split`);
  }
  for (const q of queries) {
    for (const [id, grade] of Object.entries(q.relevant)) if (!ids.has(id) || ![1, 2].includes(grade)) problems.push(`queries/${q.id}: bad relevance for ${id}`);
    if ((q.type === 'none') !== (Object.keys(q.relevant).length === 0)) problems.push(`queries/${q.id}: only type "none" may have no relevant passages`);
  }
  for (const p of pairs) if (!ids.has(p.a) || !ids.has(p.b) || p.a === p.b || !LABELS.includes(p.label)) problems.push(`pairs/${p.id}: bad passage or label`);
  const known = new Set(pairs.map(p => p.id));
  for (const id of Object.keys(human)) if (!known.has(id)) problems.push(`human-labels/${id}: unknown pair`);
  if (problems.length) throw new Error(`Invalid evaluation data:\n${problems.join('\n')}`);
  const searchHash = createHash('sha256').update(JSON.stringify([passages, queries])).digest('hex').slice(0, 12);
  return { passages, queries, pairs, searchHash };
}
