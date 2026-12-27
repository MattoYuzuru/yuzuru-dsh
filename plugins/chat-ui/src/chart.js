let echartsLoadPromise = null
function getLoadedEcharts() {
  return globalThis.__DshChatUiEcharts && typeof globalThis.__DshChatUiEcharts.init === 'function'
    ? globalThis.__DshChatUiEcharts
    : null
}
function loadEcharts(document, signal) {
  const ready = getLoadedEcharts()
  if (ready) return Promise.resolve(ready)
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  if (!echartsLoadPromise) {
    echartsLoadPromise = new Promise((resolve, reject) => {
      if (!document?.createElement) {
        reject(new Error('График недоступен без DOM.'))
        return
      }
      const parent = document.head || document.body || document.documentElement
      if (!parent?.append) {
        reject(new Error('График недоступен.'))
        return
      }
      const script = document.createElement('script')
      script.src = '/api/chat-ui/vendor/echarts.js'
      script.async = true
      script.onload = () => {
        const mod = getLoadedEcharts()
        if (mod) resolve(mod)
        else {
          echartsLoadPromise = null
          reject(new Error('Модуль графиков не инициализировался.'))
        }
      }
      script.onerror = () => {
        echartsLoadPromise = null
        reject(new Error('Не удалось загрузить библиотеку графиков.'))
      }
      parent.append(script)
    })
  }
  if (!signal) return echartsLoadPromise
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    echartsLoadPromise.then(
      v => { signal.removeEventListener('abort', onAbort); resolve(v) },
      e => { signal.removeEventListener('abort', onAbort); reject(e) },
    )
  })
}

const TYPES = new Map([
  ['line', 'Линейный график'],
  ['area', 'График с областями'],
  ['bar', 'Столбчатая диаграмма'],
  ['scatter', 'Точечная диаграмма'],
  ['pie', 'Кольцевая диаграмма'],
  ['heatmap', 'Тепловая карта'],
]);

const CHART_KEYS = new Set(['type', 'title', 'labels', 'series', 'unit', 'source', 'stacked', 'horizontal', 'smooth']);
const SERIES_KEYS = new Set(['name', 'data']);
const MAX_LABELS = 240;
const MAX_SERIES = 12;
const MAX_CELLS = 2400;
const MAX_MAGNITUDE = 1e100;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

function isRecord(value, keys) {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null)
    && Reflect.ownKeys(value).every(key => keys.has(key) && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'));
}

function isText(value, length) {
  return typeof value === 'string' && value.length <= length
    && value.trim().length > 0 && !CONTROL_CHARACTERS.test(value);
}

export function validateChart(value) {
  if (!isRecord(value, CHART_KEYS) || !TYPES.has(value.type) || !isText(value.title, 180)) {
    throw new Error('Укажите поддерживаемый тип графика и заголовок длиной до 180 символов.');
  }
  if (Object.hasOwn(value, 'stacked') && (typeof value.stacked !== 'boolean' || !['bar', 'area'].includes(value.type))) {
    throw new Error('Параметр stacked доступен только для столбцов и областей.');
  }
  if (Object.hasOwn(value, 'horizontal') && (typeof value.horizontal !== 'boolean' || value.type !== 'bar')) {
    throw new Error('Параметр horizontal доступен только для столбчатой диаграммы.');
  }
  if (Object.hasOwn(value, 'smooth') && (typeof value.smooth !== 'boolean' || !['line', 'area'].includes(value.type))) {
    throw new Error('Параметр smooth доступен только для линейного графика и областей.');
  }
  if (!Array.isArray(value.labels) || value.labels.length < 1 || value.labels.length > MAX_LABELS) {
    throw new Error(`Укажите от 1 до ${MAX_LABELS} подписей.`);
  }
  for (const label of value.labels) {
    if (!isText(label, 96)) throw new Error('Каждая подпись должна содержать от 1 до 96 символов.');
  }
  if (!Array.isArray(value.series) || value.series.length < 1 || value.series.length > MAX_SERIES
      || value.labels.length * value.series.length > MAX_CELLS) {
    throw new Error(`Укажите от 1 до ${MAX_SERIES} рядов, всего до ${MAX_CELLS} значений.`);
  }
  if ((Object.hasOwn(value, 'unit') && !isText(value.unit, 32))
      || (Object.hasOwn(value, 'source') && !isText(value.source, 300))) {
    throw new Error('Единица измерения может содержать до 32 символов, источник — до 300.');
  }

  let hasValue = false;
  for (const series of value.series) {
    if (!isRecord(series, SERIES_KEYS) || !isText(series.name, 72)
        || !Array.isArray(series.data) || series.data.length !== value.labels.length) {
      throw new Error('Укажите имя каждого ряда и по одному значению на подпись.');
    }

    let hasPositiveValue = false;
    for (const point of series.data) {
      if (point === null) continue;
      if (!Number.isFinite(point) || Math.abs(point) > MAX_MAGNITUDE) {
        throw new Error('Значения должны быть конечными числами по модулю до 10¹⁰⁰ или null.');
      }
      if (value.type === 'pie' && point < 0) {
        throw new Error('Кольцевая диаграмма принимает только неотрицательные значения.');
      }
      hasPositiveValue ||= point > 0;
      hasValue = true;
    }
    if (value.type === 'pie' && !hasPositiveValue) {
      throw new Error('Для каждого ряда кольцевой диаграммы требуется положительное значение.');
    }
  }
  if (!hasValue) throw new Error('Для графика требуется хотя бы одно числовое значение.');
  return value;
}

const PALETTES = {
  light: {
    surface: '#ffffff', text: '#1f2328', muted: '#666c75', rule: '#ededeb', border: '#e2e3e1',
    subtle: '#f6f6f4', focus: '#b2531d', accent: '#fdf0e8', strong: '#9c4718',
    tooltip: '#ffffff', zoomFill: 'rgba(239, 139, 87, .24)',
    heat: ['#fff2e8', '#fbd0b4', '#f39b6c', '#c8602d'],
    series: ['#ef8b57', '#5d8ed6', '#7e68b5', '#3b9b7a', '#d6a43f', '#c96a82',
      '#587c8f', '#a47a4d', '#8e9ab0', '#d4744f', '#58a3a1', '#b47bb7'],
  },
  dark: {
    surface: '#191c21', text: '#f0f2f5', muted: '#a9b0bc', rule: '#30353d', border: '#3a414b',
    subtle: '#23272e', focus: '#f0a074', accent: 'rgba(239, 139, 87, .16)', strong: '#ffc09e',
    tooltip: '#23272e', zoomFill: 'rgba(239, 139, 87, .28)',
    heat: ['#3b2b23', '#774b34', '#c27950', '#f6b285'],
    series: ['#f19a6b', '#7caae9', '#ad98e0', '#68c2a2', '#e7bd62', '#e891a3',
      '#86adbd', '#c7a473', '#b3bccf', '#f08f6e', '#7cc9c6', '#d29dd5'],
  },
};

const STYLES = `
  .iui-chart, .iui-chart * { box-sizing: border-box; }
  .iui-chart {
    min-width: 0;
    width: 100%;
    background: var(--chart-surface);
    color: var(--chart-text);
    border: 1px solid var(--chart-border);
    border-radius: 16px;
    box-shadow: 0 1px 2px rgba(0, 0, 0, .025);
    font: 14px/1.45 system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
  }
  .iui-chart [hidden] { display: none !important; }
  .iui-chart-header { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 10px 16px; padding: 16px 17px 2px; }
  .iui-chart-heading { margin: 0; color: var(--chart-text); font-size: 16.5px; font-weight: 650; line-height: 1.32; letter-spacing: -.01em; }
  .iui-chart-heading, .iui-chart-unit, .iui-chart-source, .iui-chart-status { overflow-wrap: anywhere; }
  .iui-chart-unit { margin: 4px 0 0; color: var(--chart-muted); font-size: 12px; }
  .iui-chart-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .iui-chart-views, .iui-chart-zoom {
    display: inline-flex; gap: 1px; padding: 2px;
    background: var(--chart-subtle); border-radius: 8px;
  }
  .iui-chart button, .iui-chart select {
    font: inherit; font-size: 12px; font-weight: 560; min-height: 28px;
    color: var(--chart-muted); padding: 4px 8px; border-radius: 6px;
  }
  .iui-chart button { background: transparent; border: 1px solid transparent; cursor: pointer; }
  .iui-chart button:hover, .iui-chart select:hover { color: var(--chart-text); background: var(--chart-subtle); }
  .iui-chart button[aria-pressed="true"] { background: var(--chart-surface); color: var(--chart-text); border-color: var(--chart-border); box-shadow: 0 1px 2px rgba(0, 0, 0, .05); }
  .iui-chart button:focus-visible, .iui-chart select:focus-visible, .iui-chart-table-wrap:focus-visible {
    outline: 2px solid var(--chart-focus); outline-offset: 2px;
  }
  .iui-chart .iui-chart-download, .iui-chart select { border: 1px solid var(--chart-border); color: var(--chart-muted); }
  .iui-chart select { min-width: 0; max-width: 100%; background: var(--chart-surface); }
  .iui-chart button:disabled { opacity: .6; cursor: default; }
  .iui-chart-zoom button { min-width: 30px; font-size: 15px; line-height: 1; }
  .iui-chart-picker { display: flex; flex: 0 1 auto; min-width: 0; align-items: center; gap: 6px; color: var(--chart-muted); }
  .iui-chart-plot { width: calc(100% - 8px); height: var(--chart-height); margin: 0 auto; }
  .iui-chart-table-wrap { max-height: 400px; margin: 12px; overflow: auto; border: 1px solid var(--chart-border); border-radius: 10px; }
  .iui-chart-table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 13px; font-variant-numeric: tabular-nums; }
  .iui-chart-table td, .iui-chart-table th { padding: 7px 10px; text-align: end; white-space: nowrap; border-bottom: 1px solid var(--chart-rule); }
  .iui-chart-table tr:last-child td, .iui-chart-table tbody tr:last-child th { border-bottom: 0; }
  .iui-chart-table thead th { position: sticky; inset-block-start: 0; z-index: 1; background: var(--chart-subtle); }
  .iui-chart-table th:first-child { position: sticky; inset-inline-start: 0; text-align: start; white-space: normal; min-width: 80px; max-width: min(34vw, 240px); overflow-wrap: anywhere; }
  .iui-chart-table tbody th { background: var(--chart-surface); font-weight: 500; }
  .iui-chart-table thead th:first-child { z-index: 2; }
  .iui-chart-source, .iui-chart-status { padding: 9px 17px 13px; color: var(--chart-muted); font-size: 12px; margin: 0; }
  .iui-chart-source { border-top: 1px solid var(--chart-rule); }
  .iui-chart-status:empty { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; }
  @media (max-width: 500px) { .iui-chart-header { padding-inline: 12px; } }
`;

const DECIMAL = new Intl.NumberFormat('ru-RU', { maximumSignificantDigits: 17 });
const SCIENTIFIC = new Intl.NumberFormat('ru-RU', { notation: 'scientific', maximumSignificantDigits: 17 });
const PERCENT = new Intl.NumberFormat('ru-RU', { style: 'percent', maximumFractionDigits: 1 });
const DECIMAL_COORDINATE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
const SYMBOLS = ['circle', 'rect', 'triangle', 'diamond'];
const LINE_TYPES = ['solid', 'dashed', 'dotted'];

function numberText(value) {
  if (value === null) return '—';
  const magnitude = Math.abs(value);
  const formatter = magnitude >= 1e12 || (magnitude > 0 && magnitude < 1e-4) ? SCIENTIFIC : DECIMAL;
  return formatter.format(value);
}

function unitText(unit) {
  return unit ? `Единица измерения · ${unit}` : 'Единица измерения не указана';
}

function shortText(value, limit = 48) {
  const letters = Array.from(value);
  return letters.length <= limit ? value : `${letters.slice(0, limit - 1).join('')}…`;
}

function tooltipText(value) {
  return shortText(value).replaceAll('{', '｛').replaceAll('}', '｝');
}

function scaleFor(labels) {
  const numbers = labels.map(label => {
    const text = label.trim().replace(',', '.');
    return DECIMAL_COORDINATE.test(text) ? Number(text) : NaN;
  });
  return numbers.every(number => Number.isFinite(number) && Math.abs(number) <= MAX_MAGNITUDE) ? numbers : null;
}

function validZoom(start, end) {
  return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end <= 100 && start < end;
}

export function chartOption(value, { dark = false, pieSeries = 0, reduceMotion = false, zoom = null } = {}) {
  const palette = dark ? PALETTES.dark : PALETTES.light;
  const { type, labels, series, unit } = value;
  const isPie = type === 'pie';
  const isHeatmap = type === 'heatmap';
  const isScatter = type === 'scatter';
  const isHorizontal = type === 'bar' && Boolean(value.horizontal);
  const scatterScale = isScatter ? scaleFor(labels) : null;
  const unitSuffix = unit ? ` ${tooltipText(unit)}` : '';
  const textStyle = { color: palette.muted, fontFamily: 'system-ui, -apple-system, sans-serif', fontSize: 12 };
  const axisLine = { lineStyle: { color: palette.border } };
  const splitLine = { lineStyle: { color: palette.rule } };
  const axisLabel = { ...textStyle, fontSize: 11, hideOverlap: true, overflow: 'truncate', width: 88 };
  const numericAxisLabel = { ...textStyle, fontSize: 11, hideOverlap: true, formatter: numberText };
  const categoryAxis = {
    type: 'category', data: labels, axisLine, axisLabel, axisTick: { show: false },
  };
  const axisTooltip = type === 'line' || type === 'area' || type === 'bar';
  const names = series.map((entry, index) => [`series-${index}`, entry.name]);
  const pieData = isPie ? series[pieSeries].data.flatMap((point, index) => (
    point > 0 ? [{ name: `slice-${index}`, value: point, itemStyle: { color: palette.series[index % palette.series.length] } }] : []
  )) : [];
  const legendNames = new Map(isPie ? labels.map((label, index) => [`slice-${index}`, label]) : names);

  const base = {
    backgroundColor: palette.surface,
    color: palette.series,
    textStyle,
    animation: !reduceMotion,
    animationDuration: 220,
    animationDurationUpdate: 120,
    tooltip: {
      trigger: axisTooltip ? 'axis' : 'item',
      axisPointer: { type: type === 'bar' ? 'shadow' : 'line', lineStyle: { color: palette.border } },
      renderMode: 'richText',
      confine: true,
      backgroundColor: palette.tooltip,
      borderColor: palette.border,
      textStyle: { ...textStyle, color: palette.text, lineHeight: 18 },
      formatter(input) {
        if (isPie) {
          const label = tooltipText(legendNames.get(input.name) ?? '');
          return `${label}\n${numberText(input.value)}${unitSuffix} · ${PERCENT.format(input.percent / 100)}`;
        }
        if (isHeatmap) {
          const [column, row, point] = input.value;
          return `${tooltipText(labels[column])} · ${tooltipText(series[row].name)}\n${numberText(point)}${unitSuffix}`;
        }
        const points = Array.isArray(input) ? input : [input];
        if (!points.length) return '';
        const label = tooltipText(labels[points[0].dataIndex] ?? '');
        return [label, ...points.map(point => {
          const seriesName = tooltipText(series[point.seriesIndex].name);
          const datum = series[point.seriesIndex].data[point.dataIndex];
          return `${seriesName} · ${numberText(datum)}${datum === null ? '' : unitSuffix}`;
        })].join('\n');
      },
    },
  };

  if (!isHeatmap) {
    base.legend = {
      type: 'scroll', selectedMode: false, left: 10, right: 10, bottom: 8,
      icon: 'circle', itemWidth: 8, itemHeight: 8, itemGap: 16, textStyle,
      pageIconColor: palette.muted, pageIconInactiveColor: palette.border, pageTextStyle: textStyle,
      formatter: name => shortText(legendNames.get(name) ?? name, 23),
    };
  }

  if (isPie) {
    return {
      ...base,
      series: [{
        type: 'pie', radius: ['46%', '70%'], center: ['50%', '43%'],
        label: { show: false },
        itemStyle: { borderColor: palette.surface, borderWidth: 2 },
        emphasis: { scaleSize: 5 },
        data: pieData,
      }],
    };
  }

  base.grid = {
    top: 12, bottom: zoom ? (isHorizontal ? 48 : 76) : isHeatmap ? 52 : 42,
    left: 10, right: isHorizontal && zoom ? 44 : 12,
    outerBoundsMode: 'same', outerBoundsContain: 'axisLabel',
  };
  if (isHorizontal) {
    base.xAxis = { type: 'value', splitNumber: 5, axisLine, axisLabel: numericAxisLabel, splitLine };
    base.yAxis = { ...categoryAxis, inverse: true };
  } else {
    base.xAxis = scatterScale
      ? { type: 'value', scale: true, splitNumber: 5, axisLine, axisLabel: numericAxisLabel, splitLine }
      : { ...categoryAxis, boundaryGap: type === 'bar' || isHeatmap || isScatter };
    base.yAxis = { type: 'value', splitNumber: 5, axisLabel: numericAxisLabel, splitLine };
  }

  if (zoom) {
    const zoomLayout = isHorizontal
      ? { orient: 'vertical', yAxisIndex: 0, right: 10, top: 14, bottom: 50, width: 16 }
      : { xAxisIndex: 0, bottom: 40, height: 22, left: 28, right: 28 };
    base.dataZoom = [{
      type: 'slider', ...zoomLayout, filterMode: 'filter', realtime: false,
      start: zoom.start, end: zoom.end, minSpan: zoom.minimum,
      backgroundColor: palette.subtle, fillerColor: palette.zoomFill,
      borderColor: palette.border, textStyle,
      handleStyle: { color: palette.surface, borderColor: palette.focus, borderWidth: 1 },
      moveHandleStyle: { color: palette.border },
      selectedDataBackground: { lineStyle: { color: palette.focus }, areaStyle: { color: palette.zoomFill } },
      labelFormatter: (_, label) => shortText(label, 18),
    }];
  }

  if (isHeatmap) {
    const points = series.flatMap(({ data }, row) => data.flatMap((point, column) =>
      point === null ? [] : [[column, row, point]]));
    const values = points.map(point => point[2]);
    const min = Math.min(...values);
    const max = Math.max(...values);
    base.yAxis = { ...categoryAxis, data: series.map(row => row.name), inverse: true };
    base.visualMap = {
      dimension: 2, orient: 'horizontal', left: 'center', bottom: 10, textStyle,
      inRange: { color: palette.heat },
      ...(min === max
        ? { type: 'piecewise', selectedMode: false, pieces: [{ value: min, label: numberText(min), color: palette.heat[2] }] }
        : { type: 'continuous', min, max, calculable: false, text: [numberText(max), numberText(min)] }),
    };
    base.series = [{ type: 'heatmap', data: points, itemStyle: { borderColor: palette.surface, borderWidth: 1 } }];
    return base;
  }

  base.series = series.map(({ data }, index) => {
    const common = { name: names[index][0], data };
    if (type === 'bar') {
      return {
        ...common, type, barMaxWidth: isHorizontal ? 22 : 28,
        ...(value.stacked ? { stack: 'total' } : {}),
        itemStyle: { borderRadius: value.stacked ? 2 : 4 },
      };
    }
    if (isScatter) {
      return {
        ...common,
        type,
        data: data.map((point, column) => [scatterScale ? scatterScale[column] : column, point]),
        symbol: SYMBOLS[index % SYMBOLS.length],
        symbolSize: 8,
        itemStyle: { opacity: 0.85 },
      };
    }
    const showSymbol = labels.length <= 18 || data.some((point, column) =>
      point !== null && data[column - 1] == null && data[column + 1] == null);
    return {
      ...common,
      type: 'line',
      connectNulls: false,
      showSymbol,
      showAllSymbol: showSymbol,
      symbol: SYMBOLS[index % SYMBOLS.length],
      symbolSize: 6,
      lineStyle: { width: 2.4, type: LINE_TYPES[index % LINE_TYPES.length] },
      smooth: Boolean(value.smooth),
      ...(value.stacked ? { stack: 'total' } : {}),
      ...(type === 'area' ? { areaStyle: { opacity: value.stacked ? 0.23 : 0.17 } } : {}),
    };
  });
  return base;
}

function element(document, tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function makeTable(document, value) {
  const wrapper = element(document, 'div', 'iui-chart-table-wrap');
  wrapper.tabIndex = 0;
  wrapper.setAttribute('role', 'region');
  wrapper.setAttribute('aria-label', 'Таблица данных');
  const table = element(document, 'table', 'iui-chart-table');
  table.setAttribute('aria-label', `${value.title}. ${unitText(value.unit)}.`);
  const heatmap = value.type === 'heatmap';
  const columnLabels = heatmap ? value.labels : value.series.map(entry => entry.name);
  const rowLabels = heatmap ? value.series.map(entry => entry.name) : value.labels;
  const headers = [heatmap ? 'Ряд' : value.type === 'scatter' ? 'X' : 'Категория', ...columnLabels];
  const head = table.createTHead().insertRow();
  for (const header of headers) {
    const cell = element(document, 'th', '', header);
    cell.scope = 'col';
    head.append(cell);
  }
  const body = table.createTBody();
  rowLabels.forEach((label, rowIndex) => {
    const row = body.insertRow();
    const labelCell = element(document, 'th', '', label);
    labelCell.scope = 'row';
    row.append(labelCell);
    columnLabels.forEach((_, columnIndex) => {
      const point = heatmap ? value.series[rowIndex].data[columnIndex] : value.series[columnIndex].data[rowIndex];
      const cell = row.insertCell();
      cell.textContent = numberText(point);
      if (point === null) cell.setAttribute('aria-label', 'Нет данных');
    });
  });
  wrapper.append(table);
  return wrapper;
}

function pngFilename(title) {
  const safe = title.normalize('NFKC').replace(/[^\p{L}\p{M}\p{N} -]/gu, '')
    .trim().replace(/\s+/gu, '-');
  return `${Array.from(safe).slice(0, 70).join('') || 'график'}.png`;
}

function canvasLines(context, text, width) {
  const lines = [];
  let line = '';
  for (const word of text.trim().split(/\s+/u)) {
    const candidate = line ? `${line} ${word}` : word;
    if (context.measureText(candidate).width <= width) {
      line = candidate;
      continue;
    }
    if (line) lines.push(line);
    line = '';
    for (const character of word) {
      if (line && context.measureText(line + character).width > width) {
        lines.push(line);
        line = '';
      }
      line += character;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export function chartPng(document, chart, value, { dark = false, pieSeries = 0 } = {}) {
  const palette = dark ? PALETTES.dark : PALETTES.light;
  const pixelRatio = 2;
  const inset = 20;
  const plot = chart.renderToCanvas({ pixelRatio, backgroundColor: palette.surface });
  const plotWidth = plot.width / pixelRatio;
  const plotHeight = plot.height / pixelRatio;
  const width = Math.max(480, plotWidth);
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas unavailable');
  const lines = [];
  let top = inset;

  function addText(text, color, size = 13, weight = 400, mark) {
    const x = inset + (mark ? 16 : 0);
    const font = `${weight} ${size}px system-ui, sans-serif`;
    context.font = font;
    for (const line of canvasLines(context, text, width - x - inset)) {
      lines.push({ text: line, x, y: top, font, color, mark });
      mark = undefined;
      top += size + 5;
    }
  }

  addText(value.title, palette.text, 19, 650);
  addText(unitText(value.unit), palette.muted);
  const selectedSeries = value.type === 'pie' ? value.series[pieSeries] : null;
  if (selectedSeries) addText(`Ряд · ${selectedSeries.name}`, palette.muted);
  const plotTop = top + 8;
  top = plotTop + plotHeight;
  if (selectedSeries) {
    top += 8;
    value.labels.forEach((label, index) => {
      if (selectedSeries.data[index] > 0) {
        addText(label, palette.text, 13, 400, palette.series[index % palette.series.length]);
      }
    });
  }
  if (value.source) {
    top += 8;
    addText(`Источник · ${value.source}`, palette.muted);
  }

  canvas.width = width * pixelRatio;
  canvas.height = Math.ceil(top + inset) * pixelRatio;
  context.scale(pixelRatio, pixelRatio);
  context.fillStyle = palette.surface;
  context.fillRect(0, 0, width, canvas.height / pixelRatio);
  context.drawImage(plot, (width - plotWidth) / 2, plotTop, plotWidth, plotHeight);
  context.textBaseline = 'top';
  for (const { text, x, y, font, color, mark } of lines) {
    if (mark) {
      context.fillStyle = mark;
      context.fillRect(inset, y + 3, 10, 10);
    }
    context.fillStyle = color;
    context.font = font;
    context.fillText(text, x, y);
  }
  return canvas.toDataURL('image/png');
}

export function mountChart(root, value, ctx = {}) {
  if (!ctx.prevalidated) value = validateChart(value);
  const document = root.ownerDocument;
  const window = document.defaultView;
  const palette = ctx.dark ? PALETTES.dark : PALETTES.light;
  const isPie = value.type === 'pie';
  const state = ctx.state ?? {};
  let view = ctx.tableOnly || state.view === 'table' ? 'table' : 'chart';
  let pieSeries = isPie && Number.isInteger(state.pieSeries)
    && state.pieSeries >= 0 && state.pieSeries < value.series.length ? state.pieSeries : 0;
  const canZoom = !isPie && value.type !== 'heatmap' && value.labels.length > 12;
  const zoom = canZoom ? {
    start: 0, end: 100,
    minimum: value.type === 'scatter' && scaleFor(value.labels) ? 1 : 200 / (value.labels.length - 1),
  } : null;
  if (zoom && validZoom(state.zoom?.start, state.zoom?.end) && state.zoom.end - state.zoom.start >= zoom.minimum) {
    zoom.start = state.zoom.start;
    zoom.end = state.zoom.end;
  }
  let chart;
  let table;
  let failed = false;

  const card = element(document, 'section', 'iui-chart');
  card.style.colorScheme = ctx.dark ? 'dark' : 'light';
  for (const token of ['surface', 'text', 'muted', 'rule', 'border', 'subtle', 'focus', 'accent', 'strong']) {
    card.style.setProperty(`--chart-${token}`, palette[token]);
  }
  const horizontalHeight = value.type === 'bar' && value.horizontal
    ? Math.min(520, Math.max(260, 88 + value.labels.length * 34)) : 292;
  const plotHeight = zoom ? 332 : value.type === 'heatmap'
    ? Math.min(420, 188 + value.series.length * 18) : horizontalHeight;
  card.style.setProperty('--chart-height', `${plotHeight}px`);
  const header = element(document, 'header', 'iui-chart-header');
  const caption = element(document, 'div');
  caption.append(element(document, 'h3', 'iui-chart-heading', value.title));
  if (value.unit) caption.append(element(document, 'p', 'iui-chart-unit', `Единица: ${value.unit}`));
  const actions = element(document, 'div', 'iui-chart-actions');
  actions.hidden = Boolean(ctx.tableOnly);
  const views = element(document, 'div', 'iui-chart-views');
  views.setAttribute('role', 'group');
  views.setAttribute('aria-label', 'Вид данных');
  const graphButton = element(document, 'button', '', 'График');
  const tableButton = element(document, 'button', '', 'Таблица');
  const download = element(document, 'button', 'iui-chart-download', 'Скачать PNG');
  for (const button of [graphButton, tableButton, download]) button.type = 'button';
  download.disabled = true;
  views.append(graphButton, tableButton);
  actions.append(views, download);

  let zoomControls;
  let zoomIn;
  let zoomOut;
  if (zoom) {
    zoomControls = element(document, 'div', 'iui-chart-zoom');
    zoomControls.setAttribute('role', 'group');
    zoomControls.setAttribute('aria-label', 'Масштаб графика');
    zoomIn = element(document, 'button', '', '+');
    zoomOut = element(document, 'button', '', '−');
    zoomIn.setAttribute('aria-label', 'Увеличить масштаб графика');
    zoomOut.setAttribute('aria-label', 'Уменьшить масштаб графика');
    zoomIn.type = zoomOut.type = 'button';
    zoomIn.disabled = zoomOut.disabled = true;
    zoomIn.addEventListener('click', () => moveZoom(2 / 3));
    zoomOut.addEventListener('click', () => moveZoom(3 / 2));
    zoomControls.append(zoomOut, zoomIn);
    actions.append(zoomControls);
  }

  let picker;
  if (isPie && value.series.length > 1) {
    picker = element(document, 'label', 'iui-chart-picker', 'Ряд');
    const select = element(document, 'select');
    value.series.forEach((entry, index) => {
      const option = element(document, 'option', '', entry.name);
      option.value = String(index);
      select.append(option);
    });
    select.value = String(pieSeries);
    select.addEventListener('change', () => {
      pieSeries = Number(select.value);
      if (chart) render();
      persist();
    });
    picker.append(select);
    actions.append(picker);
  }

  header.append(caption, actions);
  const plot = element(document, 'div', 'iui-chart-plot');
  plot.setAttribute('role', 'img');
  plot.setAttribute('aria-label', `${TYPES.get(value.type)} «${value.title}». Данные доступны в таблице.`);
  const status = element(document, 'p', 'iui-chart-status');
  status.setAttribute('role', 'status');
  card.append(header, plot, status);
  if (value.source) card.append(element(document, 'p', 'iui-chart-source', `Источник · ${value.source}`));
  const style = element(document, 'style', '', STYLES);
  root.append(style, card);

  function persist() {
    ctx.save?.({ view, pieSeries, ...(zoom ? { zoom: { start: zoom.start, end: zoom.end } } : {}) });
  }

  function updateZoomButtons() {
    if (!zoom) return;
    const span = zoom.end - zoom.start;
    zoomIn.disabled = span <= zoom.minimum + 1e-6;
    zoomOut.disabled = span >= 100 - 1e-6;
  }

  function moveZoom(factor) {
    if (!chart) return;
    const span = Math.min(100, Math.max(zoom.minimum, (zoom.end - zoom.start) * factor));
    const start = Math.max(0, Math.min(100 - span, (zoom.start + zoom.end - span) / 2));
    chart.dispatchAction({ type: 'dataZoom', start, end: start + span });
  }

  function render() {
    const reduceMotion = window?.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    download.disabled = true;
    chart.setOption(chartOption(value, { dark: ctx.dark, pieSeries, reduceMotion, zoom }), { notMerge: true });
  }

  let loading = false
  let disposed = false

  function resize() {
    if (disposed || failed || view !== 'chart' || !plot.clientWidth || !plot.clientHeight) return;
    const echarts = getLoadedEcharts()
    if (!echarts) {
      if (!loading) {
        loading = true
        plot.setAttribute('aria-busy', 'true')
        status.textContent = 'Загружаем график…'
        void loadEcharts(document, ctx.signal).then(() => {
          loading = false
          plot.removeAttribute('aria-busy')
          if (disposed || ctx.signal?.aborted) return
          status.textContent = ''
          resize()
        }, () => {
          loading = false
          plot.removeAttribute('aria-busy')
          if (disposed || ctx.signal?.aborted) return
          failed = true
          graphButton.disabled = true
          setView('table')
          status.textContent = 'График не загрузился. Данные доступны в таблице.'
        })
      }
      return
    }
    try {
      if (!chart) {
        chart = echarts.init(plot, undefined, { renderer: 'canvas', devicePixelRatio: Math.min(window?.devicePixelRatio || 1, 2) });
        chart.on('finished', () => { download.disabled = false; });
        if (zoom) {
          chart.on('datazoom', ({ start, end }) => {
            if (!validZoom(start, end)) return;
            zoom.start = start;
            zoom.end = end;
            updateZoomButtons();
            persist();
          });
          updateZoomButtons();
        }
        render();
      } else if (chart.getWidth() !== plot.clientWidth || chart.getHeight() !== plot.clientHeight) {
        chart.resize();
      }
    } catch {
      chart?.dispose();
      chart = undefined;
      failed = true;
      graphButton.disabled = true;
      setView('table');
      status.textContent = 'График не загрузился. Данные доступны в таблице.';
    }
  }

  function setView(next) {
    view = next;
    const showingTable = view === 'table';
    if (showingTable && !table) {
      table = makeTable(document, value);
      plot.after(table);
    }
    plot.hidden = showingTable;
    if (table) table.hidden = !showingTable;
    download.hidden = showingTable;
    if (zoomControls) zoomControls.hidden = showingTable;
    if (picker) picker.hidden = showingTable;
    graphButton.setAttribute('aria-pressed', String(!showingTable));
    tableButton.setAttribute('aria-pressed', String(showingTable));
    if (!showingTable) resize();
  }

  graphButton.addEventListener('click', () => {
    if (ctx.tableOnly || view === 'chart') return;
    setView('chart');
    if (!failed) persist();
  });
  tableButton.addEventListener('click', () => {
    if (view === 'table') return;
    setView('table');
    persist();
  });
  download.addEventListener('click', () => {
    if (!chart) return;
    try {
      const url = chartPng(document, chart, value, { dark: ctx.dark, pieSeries });
      if (!url.startsWith('data:image/png;base64,')) throw new Error('PNG unavailable');
      const link = element(document, 'a');
      link.href = url;
      link.download = pngFilename(value.title);
      link.hidden = true;
      card.append(link);
      link.click();
      link.remove();
      status.textContent = '';
    } catch {
      status.textContent = 'Не удалось сохранить график в PNG.';
    }
  });

  const observer = !ctx.tableOnly && window?.ResizeObserver ? new window.ResizeObserver(resize) : null;
  observer?.observe(plot);
  if (!observer && !ctx.tableOnly) window?.addEventListener('resize', resize);
  setView(view);
  return () => {
    disposed = true;
    observer?.disconnect();
    if (!observer && !ctx.tableOnly) window?.removeEventListener('resize', resize);
    chart?.dispose();
    chart = undefined;
    card.remove();
    style.remove();
  };
}
