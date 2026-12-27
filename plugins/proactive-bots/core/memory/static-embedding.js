// Fixed local Blink vocabulary. Pack UTF-16 code units in the loader worker so
// crossing into the host only transfers buffers, never parses a 220k-key map.
// Hashes only choose a probe position. Always compare the full token.
function hash(token) {
  let value = 2166136261;
  for (let i = 0; i < token.length; i++) value = Math.imul(value ^ token.charCodeAt(i), 16777619);
  return value >>> 0;
}

export function packVocabulary(tokens, size, length) {
  const slots = new Uint32Array(2 ** Math.ceil(Math.log2(size * 2)));
  const offsets = new Uint32Array(size + 1);
  const chars = new Uint16Array(length);
  let cursor = 0;
  let id = 0;
  for (const token of tokens) {
    if (id >= size) throw new Error('Too many tokens');
    offsets[id] = cursor;
    for (let i = 0; i < token.length; i++) chars[cursor++] = token.charCodeAt(i);
    let at = hash(token) % slots.length;
    while (slots[at]) at = (at + 1) % slots.length;
    slots[at] = ++id;
  }
  if (cursor !== length || id !== size) throw new Error('Unexpected vocabulary dimensions');
  offsets[size] = cursor;
  return { slots, offsets, chars };
}

function lookup({ slots, offsets, chars }, token) {
  let at = hash(token) % slots.length;
  while (slots[at]) {
    const id = slots[at] - 1;
    const start = offsets[id];
    if (offsets[id + 1] - start === token.length) {
      let i = 0;
      while (i < token.length && chars[start + i] === token.charCodeAt(i)) i++;
      if (i === token.length) return id;
    }
    at = (at + 1) % slots.length;
  }
  return -1;
}

// Greedy uncased WordPiece for short Latin and Cyrillic passages. Discard
// unknown words as a unit, including any pieces matched before the failure.
function pieces(model, word) {
  const ids = [];
  for (let start = 0; start < word.length;) {
    let end = Math.min(start + 24, word.length);
    for (; end > start; end--) {
      const term = (start ? '##' : '') + word.slice(start, end);
      const id = lookup(model, term);
      if (id < 0) continue;
      ids.push(id);
      break;
    }
    if (end === start) return [];
    start = end;
  }
  return ids;
}

const DIM = 256;
export function encodeStatic(model, input) {
  const vector = new Float32Array(DIM);
  let count = 0;
  const text = input.slice(0, 512).toLowerCase();
  outer: for (const [word] of text.matchAll(/[\p{L}\p{M}\p{N}]+|[\p{P}\p{S}]/gu)) {
    if (word.length > 48) continue;
    for (const id of pieces(model, word)) {
      const offset = id * DIM;
      for (let i = 0; i < DIM; i++) vector[i] += model.weights[offset + i];
      if (++count === 96) break outer;
    }
  }
  const norm = Math.sqrt(similarity(vector, vector));
  if (!norm) return null;
  for (let i = 0; i < DIM; i++) vector[i] /= norm;
  return vector;
}

// L2 normalization removes the averaging factor and the common int8 scale.
export function similarity(left, right) {
  let dot = 0;
  for (let i = 0; i < DIM; i++) dot += left[i] * right[i];
  return dot;
}
