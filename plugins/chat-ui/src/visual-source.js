import {parseData} from './state.js'

// Some generated tables contain two copies of the rows separated by a
// JS expression. Accept only matching literal data, never interpret code.
// Keep parseData strict everywhere else (including generic JSON fences).
export function parseVisualSource(source) {
  try {
    return {value:parseData(source)}
  } catch (error) {
    if (typeof source !== 'string' || source.length > 65536) throw error
    const marker = /\]\s*\.map\s*\?\s*\[\s*\]\s*:\s*(?=\[\s*\[)/.exec(source)
    const rows = /"rows"\s*:\s*(?=\[)/.exec(source)
    if (!marker || !rows || rows.index >= marker.index) throw error
    const start = rows.index + rows[0].length
    const flat = parseData(source.slice(start, marker.index + 1))
    const prefix = source.slice(0, start)
    const matrix = source.slice(marker.index + marker[0].length)
    const value = parseData(prefix + matrix)
    const table = value?.blocks?.[0]
    if (value?.v !== 1 || value.blocks?.length !== 1 || table?.type !== 'table' ||
        !Array.isArray(flat) || !Array.isArray(table.rows) || flat.length !== table.rows.length ||
        !table.rows.every((row, i) => Array.isArray(row) && row.every(cell => typeof cell === 'string') &&
          row.join('|') === flat[i])) throw error
    // Verify that this specific array became the table's rows. JSON.parse
    // otherwise silently accepts a later duplicate key (even an escaped one).
    const probe = parseData(prefix + '[null,' + matrix.slice(1)).blocks[0].rows
    if (probe[0] !== null || probe.length !== table.rows.length + 1) throw error
    // mountVisual applies its normal schema, content and complexity checks.
    return {value, notice:'Таблица восстановлена по совпадающим строкам.'}
  }
}
