const STOP = new Set('a an and are as at be before but by did do does for from had has have in is it its more of on or out than that the their them they this to was were which who why will with you your'.split(' '));
const stem = w => {
  const s = w.length > 4 ? w.replace(/(?:ing|ed|es|ly|s)$/, '') : w.replace(/s$/, '');
  return s.length > 3 ? s.replace(/([b-df-hj-np-tv-z])\1$/, '$1') : s;
};
export const tokens = text => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter(w => !STOP.has(w)).map(stem);
