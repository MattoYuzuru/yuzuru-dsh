// Only the renderer may add source links. In particular a generated Markdown
// link must not become an extra clickable source when converted to Telegram HTML.
export function withoutGeneratedLinks(text) {
  return String(text ?? '').replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\[([^\]\n]{1,250})\]\([^\n)]*\)/g, '$1')
    .replace(/(?:[a-z][a-z0-9+.-]{1,16}:\/\/|(?:javascript|mailto|data):|www\.)\S+/giu, '')
    .replace(/(?<![\p{L}\p{N}_-])(?:[\p{L}\p{N}_-]{1,63}\.){1,20}(?:[\p{L}]{2,63}|xn--[a-z0-9-]{2,59})(?![\p{L}\p{N}_-])(?:[/?#]\S*)?/giu,
      word => /^[\w-]+\.js$/iu.test(word) ? word : '')
    .trim();
}
