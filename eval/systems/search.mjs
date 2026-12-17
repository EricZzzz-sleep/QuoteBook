// Search systems. Each one: { name, shipped?, create({ passages, app }) -> async query => ranked passage ids }.
// `app` is the real frontend/writing-store.js. Return [] when nothing is good enough.
import { tokens } from './text.mjs';

const current = {
  name: 'current',
  shipped: true, // What the quote library and editor sidebar use today; CI gates on it.
  create: ({ passages, app }) => query => passages.filter(p => app.quoteMatches(p, query, '', '')).map(p => p.id),
};

const bm25 = {
  name: 'bm25',
  create({ passages }) {
    const docs = passages.map(p => tokens(`${p.quote} ${p.note} ${p.sourceTitle} ${p.author}`));
    const avg = docs.reduce((n, d) => n + d.length, 0) / docs.length;
    const df = new Map();
    for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
    return query => docs.map((d, i) => {
      let score = 0;
      for (const t of new Set(tokens(query))) {
        const tf = d.filter(x => x === t).length;
        if (tf) score += Math.log(1 + (docs.length - df.get(t) + 0.5) / (df.get(t) + 0.5)) * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * d.length / avg));
      }
      return { id: passages[i].id, score };
    }).filter(r => r.score > 0).sort((a, b) => b.score - a.score).map(r => r.id);
  },
};

export default [current, bm25];
