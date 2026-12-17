// Pure metric functions. Grades: 2 = directly answers, 1 = partly relevant.
const mean = xs => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const dcg = grades => grades.reduce((sum, g, i) => sum + (2 ** g - 1) / Math.log2(i + 2), 0);

export function scoreQuery(ranked, relevant) {
  const wanted = Object.keys(relevant);
  const firstHit = ranked.slice(0, 10).findIndex(id => relevant[id]);
  return {
    recall5: ranked.slice(0, 5).filter(id => relevant[id]).length / Math.min(5, wanted.length),
    mrr10: firstHit < 0 ? 0 : 1 / (firstHit + 1),
    ndcg10: dcg(ranked.slice(0, 10).map(id => relevant[id] || 0)) / dcg(Object.values(relevant).sort((a, b) => b - a).slice(0, 10)),
    empty: ranked.length ? 0 : 1,
  };
}

export function average(rows) {
  return Object.fromEntries(['recall5', 'mrr10', 'ndcg10', 'empty'].map(k => [k, mean(rows.map(r => r[k]))]));
}

export function classify(gold, predicted, labels) {
  const confusion = Object.fromEntries(labels.map(g => [g, Object.fromEntries(labels.map(p => [p, 0]))]));
  gold.forEach((g, i) => { confusion[g][predicted[i]] += 1; });
  const perLabel = Object.fromEntries(labels.map(l => {
    const tp = confusion[l][l];
    const support = labels.reduce((n, p) => n + confusion[l][p], 0);
    const guessed = labels.reduce((n, g) => n + confusion[g][l], 0);
    const precision = guessed ? tp / guessed : 0, recall = support ? tp / support : 0;
    return [l, { precision, recall, f1: precision + recall ? 2 * precision * recall / (precision + recall) : 0, support }];
  }));
  return {
    accuracy: mean(gold.map((g, i) => Number(g === predicted[i]))),
    macroF1: mean(labels.filter(l => perLabel[l].support).map(l => perLabel[l].f1)),
    perLabel, confusion,
  };
}

// Cohen's kappa: agreement between two labellers beyond chance.
export function kappa(a, b) {
  const observed = mean(a.map((x, i) => Number(x === b[i])));
  const expected = [...new Set([...a, ...b])].reduce((s, l) => s + mean(a.map(x => Number(x === l))) * mean(b.map(x => Number(x === l))), 0);
  return expected === 1 ? 1 : (observed - expected) / (1 - expected);
}

// Paired bootstrap 95% interval for mean(b - a). Seeded, so reports are repeatable.
export function bootstrapDiff(a, b, rounds = 5000) {
  let seed = 42;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
  const diffs = b.map((x, i) => x - a[i]);
  const samples = Array.from({ length: rounds }, () => mean(diffs.map(() => diffs[Math.floor(random() * diffs.length)]))).sort((x, y) => x - y);
  return { diff: mean(diffs), low: samples[Math.floor(rounds * 0.025)], high: samples[Math.floor(rounds * 0.975)] };
}
