import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanPreview, extractMessageText, stripMarkdown, truncateText } from '../core/text.js';

test('truncateText counts Unicode code points and appends an ellipsis', () => {
  assert.equal(truncateText('  one   two  ', 20), 'one two');
  assert.equal(truncateText('😀😀😀', 2), '😀…');
  assert.equal(truncateText('abc', 0), '');
});

test('extractMessageText joins only text blocks', () => {
  assert.equal(extractMessageText([
    { type: 'text', text: ' first ' },
    { type: 'reasoning', text: 'hidden' },
    { type: 'tool-call', text: 'hidden' },
    { type: 'text', text: 'second' },
  ]), 'first second');
  assert.equal(extractMessageText('plain'), 'plain');
  assert.equal(extractMessageText(null), '');
});

test('stripMarkdown cleans headings, emphasis, links, code fences and bare URLs', () => {
  const raw = '# Done\n**Finished** the [fix](https://example.com/a) in `src/app.js`.\n\n```ts\nconst veryLongFencedBlock = "this block is longer than forty characters and should be dropped";\n```\n\n> Next https://example.com/noise';
  assert.equal(stripMarkdown(raw), 'Done Finished the fix in src/app.js. Next');
  assert.equal(cleanPreview('**Done**  now', 20), 'Done now');
});
