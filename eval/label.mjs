// Blind labelling: shows each unlabelled pair without its draft label. Saves after every answer.
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { HUMAN_LABELS, LABELS, loadData, loadHumanLabels } from './data.mjs';

const { passages, pairs } = loadData();
const byId = new Map(passages.map(p => [p.id, p]));
const human = loadHumanLabels();
// Scattered order, so neighbours do not give the label away.
const order = id => [...id].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0, 2166136261);
const todo = pairs.filter(p => !human[p.id]).sort((x, y) => order(x.id) - order(y.id));
const keys = LABELS.map((l, i) => `${i + 1}=${l}`).join('  ');
const rl = createInterface({ input: process.stdin, output: process.stdout });

const show = () => {
  console.log(`\n[${pairs.length - todo.length + 1}/${pairs.length}]\n  A: ${byId.get(todo[0].a).quote}\n  B: ${byId.get(todo[0].b).quote}`);
  rl.setPrompt(`${keys}  s=skip  q=quit > `);
  rl.prompt();
};
let skipped = 0;
if (!todo.length) { console.log('Every pair is labelled.'); rl.close(); } else show();
rl.on('line', line => {
  if (!todo.length) return;
  const answer = line.trim().toLowerCase();
  if (answer === 'q') { rl.close(); return; }
  const label = LABELS[Number(answer) - 1];
  if (!label && answer !== 's') { rl.prompt(); return; }
  const pair = todo.shift();
  if (label) {
    human[pair.id] = label;
    writeFileSync(HUMAN_LABELS, `${JSON.stringify(human, null, 2)}\n`);
  } else skipped += 1;
  if (todo.length) show();
  else { console.log(skipped ? `Done, ${skipped} skipped.` : 'Every pair is labelled.'); rl.close(); }
});
