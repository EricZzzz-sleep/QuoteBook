# Evaluation harness

Measures how well QuoteBook finds passages and (later) how well it labels relationships between them, so each upgrade has a number to beat.

```bash
npm run eval                  # dev split: use this while tuning
npm run eval -- --split test  # held-out split: use this for final numbers only
npm run eval:label            # label relationship pairs yourself, without seeing the drafts
npm run eval:check            # CI gate, also run by scripts/harness.py as L2/eval-search-quality
```

## What is measured

**Search**: Recall@5, MRR@10 and nDCG@10 per query type, plus `Empty` (a good passage exists but nothing came back) and `FalseHit` (something came back for a query with no answer).

| Type | Meaning |
| --- | --- |
| `exact` | the query appears word for word in the passage |
| `words` | same words, different order or ending |
| `paraphrase` | same idea, mostly different words |
| `none` | no passage answers it |

`current` calls the app's real `quoteMatches` from `frontend/writing-store.js`. `bm25` is a keyword-ranking challenger that is not in the app.

**Relationships**: precision and recall per label, and macro F1.

| Label | B, read next to A, … |
| --- | --- |
| `supports` | makes A's claim more believable |
| `contrasts` | makes A's claim less believable |
| `nuances` | accepts A but limits when, where or for whom it holds |
| `theme` | same topic, no bearing on A's claim |
| `unrelated` | different topic |

## Add a system

Add an object to `systems/search.mjs` or `systems/relations.mjs`; the comment at the top of each file gives its shape. Functions may be async, so a local embedding model fits. When a new search ships in the app, move `shipped: true` to it and run `npm run eval -- --update-baseline`.

## Limits

- Passages are invented for this test. Do not cite their claims.
- Queries, relevance grades and draft pair labels were written by an AI that could see the passages. They need review by a person, and real users' queries would be better.
- The set is small (48 passages, 36 queries, 53 pairs), so treat small differences as noise and read the 95% interval. About 200 pairs would make a publishable set.
- Once you tune against the test split, it stops being held out.
