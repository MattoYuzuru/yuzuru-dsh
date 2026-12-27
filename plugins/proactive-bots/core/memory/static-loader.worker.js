// One-shot worker, with only the operator-supplied path. No chat, bot, or
// profile data. Pin bytes before parsing the tokenizer or inspecting vectors.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { sha256Hex } from '../shared/hash.js';
import { packVocabulary } from './static-embedding.js';

function pinned(name, size, sha) {
  const fd = openSync(join(workerData, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.size !== size) throw new Error('Bad model size');
    const data = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const count = readSync(fd, data, offset, size - offset, offset);
      if (!count) throw new Error('Truncated model');
      offset += count;
    }
    if (sha256Hex(data) !== sha) throw new Error('Bad model digest');
    return data;
  } finally { closeSync(fd); }
}

// Only parse the contiguous WordPiece entries in the SHA-pinned revision.
// Building the complete JSON object can leave another 100 MiB in V8 pages.
function* tokens(json) {
  let index = json.indexOf('"vocab": {');
  if (index < 0) throw new Error('Missing vocabulary');
  for (let id = 0; id < 220000; id++) {
    index = json.indexOf(10, index) + 1;
    const end = json.indexOf(10, index);
    const line = json.toString('utf8', index, end);
    const colon = line.lastIndexOf(':');
    if (Number.parseInt(line.slice(colon + 1), 10) !== id) throw new Error('Unexpected token ID');
    yield JSON.parse(line.slice(0, colon));
  }
}

try {
  const json = pinned('tokenizer.json', 11647800, 'ef35c27d219591f17dede1e0c14f4c5b9ccf5240faad4b1bb24bcbf51470b97d');
  const vocab = packVocabulary(tokens(json), 220000, 1058946);
  // Only the pinned revision has this exact 88-byte header and [250000, 256]
  // int8 matrix. Added CJK tokens are outside the RU/EN WordPiece vocabulary.
  const data = pinned('model.safetensors', 64000088, '728507cfe6788644c6186c18d883c3804468cd14fa317d938a596c12b34df88d');
  const weights = new Int8Array(data.buffer, data.byteOffset + 88, 64000000);
  const model = { ...vocab, weights };
  parentPort.postMessage(model, Object.values(model).map(a => a.buffer));
} catch {
  // Avoid exposing profile, path or parser details even on malformed input.
  parentPort.postMessage(null);
}
