import { parseData } from './state.js';
import { validateVisual } from './visual.js';
import { validateChart } from './chart.js';

const VISUAL_ROOT_KEYS = new Set(['v', 'title', 'subtitle', 'footer', 'blocks']);
const CHART_REQUIRED_KEYS = ['type', 'title', 'labels', 'series'];

// Strictly detect valid dsh-visual or dsh-chart JSON payloads when a model
// mistakenly labels the Markdown fence as ```json instead of ```dsh-visual
// or ```dsh-chart. Ordinary JSON snippets return null so DSH renders them
// untouched as plain code blocks.
export function detectJsonFence(code) {
  if (typeof code !== 'string' || code.length < 24 || code.length > 65536) return null;
  const trimmed = code.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  const maybeVisual = trimmed.includes('"blocks"') && trimmed.includes('"v"');
  const maybeChart = trimmed.includes('"labels"') && trimmed.includes('"series"') && trimmed.includes('"type"');
  if (!maybeVisual && !maybeChart) return null;
  let value;
  try {
    value = parseData(trimmed);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (maybeVisual && value.v === 1 && Array.isArray(value.blocks)
      && Object.keys(value).every(key => VISUAL_ROOT_KEYS.has(key))) {
    try {
      validateVisual(value);
      return 'dsh-visual';
    } catch {
      return null;
    }
  }
  if (maybeChart && CHART_REQUIRED_KEYS.every(key => Object.hasOwn(value, key))) {
    try {
      validateChart(value);
      return 'dsh-chart';
    } catch {
      return null;
    }
  }
  return null;
}
