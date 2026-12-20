// The same text can occur inside a multiline label. Change ONLY the link
// flagged by the parser, not every matching line. Refuse ambiguous locations:
// Mermaid strips comment lines before parsing, so offsets can move.
export function repairCrossEdge(code, error) {
  const {token,loc} = error?.hash ?? {}
  if (token !== 'LINK' || !loc || !/^(?:flowchart|graph)\b/i.test(code) || code.includes('%%')) return null
  const lines = code.split('\n')
  const index = loc.first_line - 1
  const line = lines[index]
  const edge = line?.match(/^([ \t]*[\w-]+[ \t]+)-\.x\.-\s*(?:\|[^|\n]+\|\s*)?[\w-]+\s*(?:;\s*)?$/)
  // Mermaid 12 reports the end of the preceding '-.' token (zero based).
  if (!edge || loc.last_line !== loc.first_line || loc.last_column !== edge[1].length + 2) return null
  lines[index] = line.replace('-.x.-','-.-x')
  return lines.join('\n')
}

// Offer a second layout only for horizontal flowcharts. Preserve the edge
// direction and let Mermaid do the layout, including any nested subgraphs.
export function verticalLayout(code) {
  const alternate = code.replace(/^((?:flowchart|graph)\s+)(LR|RL)\b/i,
    (_, prefix, dir) => prefix + (dir.toUpperCase() === 'LR' ? 'TD' : 'BT'))
  return alternate === code ? null : alternate
}

// At 16px a scale below 0.8 makes labels smaller than 13px. Do not trade
// the requested direction for an even wider (e.g. highly branched) graph.
export function preferVertical(available, original, vertical) {
  return available > 0 && available < original * 0.8 && vertical < original * 0.9
}
