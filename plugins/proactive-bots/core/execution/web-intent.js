// Read only the original owner's instruction. No defaults or inferred
// permissions: a single named web tool can only narrow an existing grant.
const noOthers = /(?<!\p{L})(?:не\s+используй\s+другие\s+инструменты|(?:do not|don['’]t)\s+use\s+(?:any\s+)?other\s+tools|no\s+other\s+tools)[ \t]*(?=$|[.!?;\n])/iu;
const exclusive = /(?<!\p{L})(?:(?:только\s+(?:через\s+)?|(?:используй|через|using|via|use)\s+(?:только|only)\s+)web_(?:search|fetch)\b|\bweb_(?:search|fetch)\s+only\b)/iu;
export function exclusiveWebTool(input) {
  if (typeof input !== 'string' || input.length > 2400) return null;
  const text = input.toLowerCase();
  const names = new Set(text.match(/\bweb_(?:search|fetch)\b/gu) ?? []);
  if (names.size !== 1) return null;
  if (exclusive.test(text) || (noOthers.test(text)
    && /(?<!\p{L})(?:через|используй|using|via|use)\s+web_(?:search|fetch)\b/iu.test(text))) return [...names][0];
  return null;
}

// A restriction on a named tool in one numbered work item doesn't
// withdraw a request for parallel workers. Keep ambiguous prose intact.
export function forParallelClassification(text) {
  if (!/(?:не\s+используй\s+другие\s+инструменты)/iu.test(text)) return text;
  return text.split('\n').map(line => {
    if (!/^\s*(?:\d+[.)]|[-*])\s+/u.test(line) || !exclusiveWebTool(line)) return line;
    return line.replace(noOthers, ' ');
  }).join('\n');
}
