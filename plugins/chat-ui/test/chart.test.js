import assert from 'node:assert/strict';
import test from 'node:test';
import { chartOption, chartPng, validateChart } from '../src/chart.js';

const example = {
  type: 'line',
  title: 'Выручка за квартал',
  labels: ['Январь', 'Февраль', 'Март'],
  series: [{ name: 'Текущий год', data: [17, null, 25] }],
  unit: 'млн ₽',
  source: 'Ежемесячный отчёт',
};

test('accepts all six chart types and sparse measurements represented by null', () => {
  for (const type of ['line', 'bar', 'scatter', 'pie', 'heatmap', 'area']) {
    const value = { ...example, type };
    assert.equal(validateChart(value), value);
  }
  assert.doesNotThrow(() => validateChart({
    ...example,
    type: 'heatmap',
    series: [...example.series, { name: 'Прошлый год', data: [-10, 0, 10] }],
  }));
  assert.doesNotThrow(() => validateChart({
    ...example,
    type: 'pie',
    series: [...example.series, { name: 'Прошлый год', data: [10, 0, null] }],
  }));
});

test('accepts presentation options on compatible chart types and rejects them elsewhere', () => {
  assert.doesNotThrow(() => validateChart({ ...example, type: 'bar', stacked: true, horizontal: true }));
  assert.doesNotThrow(() => validateChart({ ...example, type: 'area', stacked: true, smooth: true }));
  assert.doesNotThrow(() => validateChart({ ...example, type: 'line', smooth: true }));
  for (const extra of [
    { type: 'pie', stacked: true },
    { type: 'line', horizontal: true },
    { type: 'bar', smooth: true },
    { type: 'bar', stacked: 'yes' },
  ]) assert.throws(() => validateChart({ ...example, ...extra }));
});

test('builds stacked, smooth and horizontal bar options without losing labels', () => {
  const stacked = chartOption({ ...example, type: 'area', stacked: true, smooth: true });
  assert.equal(stacked.series[0].stack, 'total');
  assert.equal(stacked.series[0].smooth, true);
  const horizontal = chartOption({ ...example, type: 'bar', horizontal: true });
  assert.equal(horizontal.xAxis.type, 'value');
  assert.equal(horizontal.yAxis.type, 'category');
  assert.deepEqual(horizontal.yAxis.data, example.labels);
  assert.deepEqual(horizontal.series[0].data, [17, null, 25]);
  const zoomedHorizontal = chartOption(
    { ...example, type: 'bar', horizontal: true, labels: Array.from({ length: 20 }, (_, i) => String(i)), series: [{ name: 'Ряд', data: Array(20).fill(1) }] },
    { zoom: { start: 0, end: 50, minimum: 1 } },
  );
  assert.equal(zoomedHorizontal.dataZoom[0].yAxisIndex, 0);
  assert.equal(zoomedHorizontal.dataZoom[0].xAxisIndex, undefined);
  assert.equal(zoomedHorizontal.dataZoom[0].orient, 'vertical');
  assert.ok(zoomedHorizontal.dataZoom[0].width > 0);
  assert.ok(zoomedHorizontal.dataZoom[0].right > 0);
  assert.ok(zoomedHorizontal.dataZoom[0].top > 0);
  assert.ok(zoomedHorizontal.grid.right > 12);
  assert.equal(zoomedHorizontal.dataZoom[0].height, undefined);
});

test('keeps content strings as text and rejects chart engine configuration', () => {
  assert.doesNotThrow(() => validateChart({
    ...example,
    title: 'Квартал <Q1>',
    labels: ['<img>', 'Канал A & B', '{Название}'],
  }));
  assert.throws(() => validateChart({ ...example, tooltip: { renderMode: 'html' } }));
  assert.throws(() => validateChart({
    ...example, series: [{ ...example.series[0], itemStyle: { color: 'red' } }],
  }));
  assert.throws(() => validateChart({
    ...example, series: [{ ...example.series[0], ['__proto__']: {} }],
  }));
  const getter = Object.defineProperty({ ...example }, 'title', {
    get() { assert.fail('A chart property getter should never run'); },
  });
  assert.throws(() => validateChart(getter), /поддерживаемый тип/);
});

test('rejects invalid text, unsupported types and unaligned data', () => {
  for (const value of [
    null,
    [],
    { ...example, type: 'custom' },
    { ...example, title: '   ' },
    { ...example, title: 'a'.repeat(181) },
    { ...example, labels: ['a', 'b', 'c\u202e'] },
    { ...example, labels: [] },
    { ...example, source: null },
    { ...example, unit: 5 },
    { ...example, series: [] },
    { ...example, series: [{ name: '', data: [0, 1, 2] }] },
    { ...example, series: [{ name: 'Год', data: [0] }] },
  ]) {
    assert.throws(() => validateChart(value));
  }
});

test('rejects omitted cells, nonfinite and unplottable numbers, and charts without values', () => {
  const withData = data => ({ ...example, series: [{ name: 'Год', data }] });
  for (const data of [
    [NaN, 1, 2],
    [Infinity, 1, 2],
    [1e120, 1, 2],
    ['10', 1, 2],
    [null, null, null],
    Object.assign(Array(3), { 0: 1, 2: 2 }),
  ]) {
    assert.throws(() => validateChart(withData(data)));
  }
  assert.doesNotThrow(() => validateChart(withData([0, null, 0])));
});

test('pie requires nonnegative measurements and at least one positive value in each series', () => {
  assert.throws(() => validateChart({
    ...example, type: 'pie', series: [{ name: 'Ряд', data: [-1, 1, null] }],
  }), /неотрицательные/);
  assert.throws(() => validateChart({
    ...example, type: 'pie', series: [...example.series, { name: 'Ряд', data: [0, null, 0] }],
  }), /положительное/);
});

test('caps dataset dimensions and cell count', () => {
  const labels = Array.from({ length: 240 }, (_, index) => String(index));
  const series = Array.from({ length: 12 }, (_, index) => ({ name: `Ряд ${index}`, data: labels.map(() => 1) }));
  assert.doesNotThrow(() => validateChart({ ...example, labels, series: series.slice(0, 10) }));
  assert.throws(() => validateChart({ ...example, labels, series }));
  assert.throws(() => validateChart({ ...example, labels: [...labels, '241'], series: series.slice(0, 1) }));
  assert.throws(() => validateChart({
    ...example, labels: labels.slice(0, 1), series: [...series, series[0]].map(({ data, ...entry }) => ({ ...entry, data: data.slice(0, 1) })),
  }));
});

test('resolves registered local data, without mutable presets or remote references', () => {
  const reference = { dataset: 'demo-monthly' };
  const resolved = validateChart(reference);
  assert.equal(resolved.type, 'bar');
  assert.equal(resolved.source, 'Демонстрационные данные');
  assert.deepEqual(resolved.series[0].data, [14, 21, 17, 26]);
  resolved.series[0].data[0] = 999;
  assert.equal(validateChart(reference).series[0].data[0], 14);
  assert.throws(() => validateChart({ dataset: 'https://example.com/data.json' }), /не зарегистрирован/);
  assert.throws(() => validateChart({ dataset: '__proto__' }), /не зарегистрирован/);
  assert.throws(() => validateChart({ ...reference, title: 'Замена заголовка' }));
});

test('keeps gaps open and shows isolated line and area measurements beyond the symbol threshold', () => {
  const labels = Array.from({ length: 20 }, (_, column) => String(column));
  const data = labels.map((_, column) => column === 1 || column === 19 ? column : null);
  for (const type of ['line', 'area']) {
    const option = chartOption({ ...example, type, labels, series: [{ name: 'Ряд', data }] });
    assert.equal(option.series[0].showSymbol, true);
    assert.equal(option.series[0].showAllSymbol, true);
    assert.equal(option.series[0].connectNulls, false);
    assert.deepEqual(option.series[0].data, data);
  }
  const dense = chartOption({ ...example, labels, series: [{ name: 'Ряд', data: labels.map(Number) }] });
  assert.equal(dense.series[0].showSymbol, false);
});

test('formats axis tooltips as plain rich text and preserves missing measurements', () => {
  const value = {
    ...example,
    labels: ['Январь', '{Февраль}', 'Март'],
    series: [...example.series, { name: '<Канал>', data: [1, 0.011, 3] }],
  };
  const option = chartOption(value);
  assert.equal(option.tooltip.trigger, 'axis');
  assert.equal(option.tooltip.renderMode, 'richText');
  assert.equal(option.tooltip.formatter([
    { seriesIndex: 0, dataIndex: 1 }, { seriesIndex: 1, dataIndex: 1 },
  ]), '｛Февраль｝\nТекущий год · —\n<Канал> · 0,011 млн ₽');
});

test('omits null heatmap cells and distinguishes nearby values on the color scale and axes', () => {
  const value = { ...example, type: 'heatmap', series: [{ name: 'Ряд', data: [0.011, null, 0.014] }] };
  const option = chartOption(value);
  assert.deepEqual(option.series[0].data, [[0, 0, 0.011], [2, 0, 0.014]]);
  assert.deepEqual(option.visualMap.text, ['0,014', '0,011']);
  assert.equal(option.tooltip.formatter({ value: option.series[0].data[1] }), 'Март · Ряд\n0,014 млн ₽');
  const equalValues = chartOption({ ...value, series: [{ name: 'Ряд', data: [0, null, 0] }] });
  assert.deepEqual(equalValues.visualMap.pieces.map(({ value, label }) => ({ value, label })), [{ value: 0, label: '0' }]);

  const scatter = chartOption({ ...example, type: 'scatter', labels: ['100000', '100001', '100004'] });
  assert.deepEqual([100000, 100004].map(scatter.xAxis.axisLabel.formatter), ['100 000', '100 004']);
  assert.deepEqual([0.011, 0.014].map(scatter.yAxis.axisLabel.formatter), ['0,011', '0,014']);
});

test('applies the supplied zoom window and keeps slider labels bounded', () => {
  const labels = Array.from({ length: 20 }, (_, column) => `Месяц с длинной подписью ${column}`);
  const value = { ...example, labels, series: [{ name: 'Ряд', data: labels.map((_, column) => column) }] };
  assert.equal(chartOption(value).dataZoom, undefined);
  const option = chartOption(value, { zoom: { start: 17, end: 78, minimum: 200 / 19 } });
  const [zoom] = option.dataZoom;
  assert.deepEqual([zoom.start, zoom.end, zoom.minSpan], [17, 78, 200 / 19]);
  assert.equal(zoom.xAxisIndex, 0);
  assert.equal(zoom.filterMode, 'filter');
  assert.equal(zoom.labelFormatter(0, labels[0]), 'Месяц с длинной п…');
});

test('PNG composition includes the contextual labels for the selected pie series', () => {
  const text = [];
  const plotted = [];
  const context = {
    measureText: line => ({ width: line.length * 7 }),
    scale() {},
    fillRect() {},
    fillText(line) { text.push(line); },
    drawImage(plot) { plotted.push(plot); },
  };
  const canvas = { getContext: () => context, toDataURL: mime => `data:${mime};base64,stub` };
  const document = { createElement: () => canvas };
  const plot = { width: 640, height: 600 };
  const chart = { renderToCanvas: () => plot };
  const value = {
    ...example,
    type: 'pie',
    series: [...example.series, { name: 'Прошлый год', data: [null, 8, 0] }],
  };
  assert.equal(chartPng(document, chart, value, { pieSeries: 1 }), 'data:image/png;base64,stub');
  assert.deepEqual(plotted, [plot]);
  assert.deepEqual(text, ['Выручка за квартал', 'Единица измерения · млн ₽', 'Ряд · Прошлый год',
    'Февраль', 'Источник · Ежемесячный отчёт']);
  text.length = 0;
  chartPng(document, chart, { ...example, unit: undefined });
  assert.ok(text.includes('Единица измерения не указана'));
});
