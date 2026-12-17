// Relationship systems. Each one: { name, create({ trainPairs }) -> async (passageA, passageB) => label }.
// `trainPairs` holds the dev split only. The app has no predictor yet, so these are floors to beat.
import { tokens } from './text.mjs';

const majority = {
  name: 'majority',
  create({ trainPairs }) {
    const counts = {};
    for (const p of trainPairs) counts[p.label] = (counts[p.label] || 0) + 1;
    const top = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b))[0];
    return () => top;
  },
};

const lexical = {
  name: 'lexical',
  create: () => (a, b) => {
    const left = new Set(tokens(a.quote)), right = new Set(tokens(b.quote));
    const shared = [...left].filter(t => right.has(t)).length;
    const text = `${a.quote} ${b.quote}`.toLowerCase();
    if (/\b(only|once|but not|confined|except|when)\b/.test(text) && shared) return 'nuances';
    if (/\b(no|not|little|fell|vanished|barely)\b/.test(text) && shared) return 'contrasts';
    return shared ? 'supports' : 'unrelated';
  },
};

export default [majority, lexical];
