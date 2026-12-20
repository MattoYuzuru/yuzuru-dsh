/** Text extraction and Markdown cleanup for short notification previews. */

export function truncateText(input, max) {
  const text = String(input ?? '').replace(/\s+/g, ' ').trim();
  if (!Number.isFinite(max) || max <= 0) return '';
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  if (max === 1) return '…';
  return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** Join the text blocks of a DSH message; tool/image/reasoning blocks are ignored. */
export function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      const piece = block.text.trim();
      if (piece) parts.push(piece);
    }
  }
  return parts.join(' ');
}

/** Convert Markdown-heavy assistant output into one short notification line. */
export function stripMarkdown(input) {
  let text = String(input ?? '');
  if (!text) return '';
  text = text.replace(/```[^\n`]*\n?([\s\S]*?)```/g, (_m, body) => {
    const clean = String(body ?? '').replace(/\s+/g, ' ').trim();
    return clean.length > 0 && clean.length <= 40 ? clean : ' ';
  });
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt) => (alt ? ` ${alt} ` : ' '));
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/https?:\/\/\S+/g, '');
  text = text.replace(/`+([^`]+)`+/g, '$1');
  text = text.replace(/^\s*([-*_])\1{2,}\s*$/gm, ' ');
  text = text.replace(/^\s*#{1,6}\s+/gm, '');
  text = text.replace(/^\s*>\s?/gm, '');
  text = text.replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '');
  text = text.replace(/\|/g, ' ');
  text = text.replace(/(\*\*|__|~~)(.*?)\1/g, '$2');
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1$2');
  text = text.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, '$1$2');
  text = text.replace(/<\/?[a-zA-Z][^>\n]*>/g, ' ');
  return text.replace(/\s+/g, ' ').trim();
}

export function cleanPreview(input, max = 180) {
  return truncateText(stripMarkdown(input), max);
}
