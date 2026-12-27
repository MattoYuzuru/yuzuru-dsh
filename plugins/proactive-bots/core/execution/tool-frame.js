// Both Dots packages ship independently. Match DeepSeek's DSML opening tags
// (V4 tool_calls, V3.2 function_calls and doubled-pipe calls) as well as leaked
// XML `<tool_call>` / `<function_calls>` frames (CM-7).
// Never decode a name or parameters. A literal example is not an instruction.
const opener = /(?:<[｜|]{1,2}DSML[｜|]{1,2}\s*(?:(?:tool_|function_)?calls\s*>|invoke\s+name\s*=)|<\s*(?:tool_call|function_calls)\b[^>]*>)/i;

export function hasToolFrame(text, { allowJson = false } = {}) {
  if (typeof text !== 'string' || !opener.test(text)) return false;
  // A complete JSON value can legitimately carry the markup as string data.
  if (allowJson) {
    try { JSON.parse(text); return false; } catch { /* e.g. a routing header followed by a frame */ }
  }
  let fence = '', pending = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (fence) {
      if (trimmed.startsWith(fence) && /^(?:`+|~+)$/.test(trimmed)) {
        fence = '';
        pending = false;
      } else if (opener.test(line)) pending = true;
      continue;
    }
    const start = /^(?:`{3,}|~{3,})/.exec(trimmed);
    if (start) { fence = start[0]; continue; }
    if (trimmed.startsWith('>')) continue;
    const prose = line.replace(/`[^`]*`|["'“‘«]<[^<>]*>["'”’»]/g, '');
    if (opener.test(prose)) return true;
  }
  return pending; // An unfinished fence is not a complete example.
}
