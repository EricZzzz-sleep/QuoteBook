// QuoteBook evaluation harness. See eval/README.md.
//   node eval/run.mjs                    report on the dev split (use while tuning)
//   node eval/run.mjs --split test       report on the held-out split (use for final numbers)
//   node eval/run.mjs --check            CI gate: shipped search must not fall below eval/baseline.json
//   node eval/run.mjs --update-baseline  accept the shipped search's current scores
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { loadData, LABELS } from './data.mjs';
import { average, bootstrapDiff, classify, kappa, scoreQuery } from './metrics.mjs';
import searchSystems from './systems/search.mjs';
import relationSystems from './systems/relations.mjs';

const here = name => fileURLToPath(new URL(name, import.meta.url));
const BASELINE = here('./baseline.json');
const { values: args } = parseArgs({ options: { split: { type: 'string', default: 'dev' }, check: { type: 'boolean' }, 'update-baseline': { type: 'boolean' } } });
if (!['dev', 'test', 'all'].includes(args.split)) throw new Error('--split must be dev, test or all');

// Bundle the real app module so Node evaluates the code users run, not a copy.
async function loadApp() {
  const dir = mkdtempSync(join(tmpdir(), 'quotebook-eval-'));
  try {
    const outfile = join(dir, 'app.mjs');
    await build({ entryPoints: [here('../frontend/writing-store.js')], bundle: true, format: 'esm', platform: 'neutral', outfile, logLevel: 'error' });
    return await import(pathToFileURL(outfile));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function evaluateSearch(system, data, queries, app) {
  const search = await system.create({ passages: data.passages, app });
  const ids = new Set(data.passages.map(p => p.id));
  const perQuery = [];
  let falseHits = 0;
  for (const q of queries) {
    const ranked = await search(q.query);
    if (new Set(ranked).size !== ranked.length || ranked.some(id => !ids.has(id))) throw new Error(`${system.name} returned duplicate or unknown ids for "${q.query}"`);
    if (q.type === 'none') falseHits += Number(ranked.length > 0);
    else perQuery.push({ id: q.id, type: q.type, query: q.query, top5: ranked.slice(0, 5), ...scoreQuery(ranked, q.relevant) });
  }
  const none = queries.filter(q => q.type === 'none').length;
  const byType = Object.fromEntries([...new Set(perQuery.map(r => r.type))].map(t => [t, average(perQuery.filter(r => r.type === t))]));
  return { name: system.name, overall: average(perQuery), byType, falseHitRate: none ? falseHits / none : 0, perQuery };
}

const pct = x => `${(x * 100).toFixed(1)}%`.padStart(8);
const row = (name, cells) => console.log(`  ${name.padEnd(24)}${cells.map(c => String(c).padStart(9)).join('')}`);

const data = loadData();
const app = await loadApp();

if (args.check || args['update-baseline']) {
  const shipped = await evaluateSearch(searchSystems.find(s => s.shipped), data, data.queries, app);
  const scores = { recall5: shipped.overall.recall5, mrr10: shipped.overall.mrr10, ndcg10: shipped.overall.ndcg10 };
  if (args['update-baseline']) {
    writeFileSync(BASELINE, `${JSON.stringify({ system: shipped.name, searchHash: data.searchHash, scores }, null, 2)}\n`);
    console.log(`Baseline updated for ${shipped.name}: nDCG@10 ${pct(scores.ndcg10).trim()}.`);
  } else {
    const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : null;
    const hint = 'If this is intended, run `npm run eval -- --update-baseline` and commit eval/baseline.json.';
    const fail = message => { console.error(`${message}\n${hint}`); process.exit(1); };
    if (!baseline) fail('Missing eval/baseline.json.');
    if (baseline.searchHash !== data.searchHash) fail('The search evaluation data changed, so old scores no longer compare.');
    const worse = Object.keys(scores).filter(k => scores[k] < baseline.scores[k] - 1e-6);
    if (worse.length) fail(`Search quality fell: ${worse.map(k => `${k} ${pct(baseline.scores[k]).trim()} -> ${pct(scores[k]).trim()}`).join(', ')}.`);
    console.log(`Search quality held: ${shipped.name} nDCG@10 ${pct(scores.ndcg10).trim()} on ${shipped.perQuery.length} queries.`);
  }
  process.exit(0);
}

const inSplit = r => args.split === 'all' || r.split === args.split;
const queries = data.queries.filter(inSplit), pairs = data.pairs.filter(inSplit);

console.log(`\nSEARCH  split=${args.split}, ${queries.length} queries over ${data.passages.length} passages`);
row('', ['Recall@5', 'MRR@10', 'nDCG@10', 'Empty', 'FalseHit']);
const search = [];
for (const system of searchSystems) {
  const r = await evaluateSearch(system, data, queries, app);
  search.push(r);
  row(r.name, [pct(r.overall.recall5), pct(r.overall.mrr10), pct(r.overall.ndcg10), pct(r.overall.empty), pct(r.falseHitRate)]);
  for (const [type, s] of Object.entries(r.byType)) row(`  ${type}`, [pct(s.recall5), pct(s.mrr10), pct(s.ndcg10), pct(s.empty), '']);
}
const base = search[searchSystems.findIndex(s => s.shipped)];
for (const r of search.filter(x => x !== base)) {
  r.vsShipped = bootstrapDiff(base.perQuery.map(q => q.ndcg10), r.perQuery.map(q => q.ndcg10));
  console.log(`  ${r.name} vs ${base.name}: nDCG@10 ${(r.vsShipped.diff * 100).toFixed(1)} points (95% interval ${(r.vsShipped.low * 100).toFixed(1)} to ${(r.vsShipped.high * 100).toFixed(1)})`);
}

console.log(`\nRELATIONSHIPS  split=${args.split}, ${pairs.length} pairs`);
row('', ['Accuracy', 'MacroF1']);
const byId = new Map(data.passages.map(p => [p.id, p]));
const relations = [];
for (const system of relationSystems) {
  const predict = await system.create({ trainPairs: data.pairs.filter(p => p.split === 'dev') });
  const predicted = [];
  for (const p of pairs) predicted.push(await predict(byId.get(p.a), byId.get(p.b)));
  const bad = predicted.find(l => !LABELS.includes(l));
  if (bad !== undefined) throw new Error(`${system.name} returned unknown label "${bad}"`);
  const r = { name: system.name, ...classify(pairs.map(p => p.label), predicted, LABELS), predictions: pairs.map((p, i) => ({ id: p.id, gold: p.label, predicted: predicted[i] })) };
  relations.push(r);
  row(r.name, [pct(r.accuracy), pct(r.macroF1)]);
  for (const l of LABELS) console.log(`    ${l.padEnd(12)} precision ${pct(r.perLabel[l].precision)}  recall ${pct(r.perLabel[l].recall)}  n=${r.perLabel[l].support}`);
}

const reviewed = data.pairs.filter(p => p.human);
const agreement = reviewed.length ? kappa(reviewed.map(p => p.human), reviewed.map(p => p.draftLabel)) : null;
console.log(`\nLABELS  ${reviewed.length}/${data.pairs.length} pairs labelled by a person${agreement === null ? '' : `, kappa vs draft ${agreement.toFixed(2)}`}.`);
if (reviewed.length < data.pairs.length) console.log('  DRAFT: the rest are AI-drafted. Do not publish relationship scores until `npm run eval:label` is finished.');
writeFileSync(here('../.eval-report.json'), JSON.stringify({ split: args.split, searchHash: data.searchHash, search, relations, humanLabelled: reviewed.length, pairs: data.pairs.length, kappa: agreement }, null, 2));
console.log('  Per-query results: .eval-report.json\n');
