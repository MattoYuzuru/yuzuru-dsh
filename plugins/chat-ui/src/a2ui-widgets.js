import { mountChart, validateChart } from './chart.js'
import { mountWidget, validateWidget } from './widgets.js'

function widgetValue(value, template) {
  if (Object.hasOwn(value, 'v') || Object.hasOwn(value, 'template')) {
    throw new Error('В компоненте A2UI шаблон и версия определяются типом компонента.')
  }
  return { ...value, v: 1, template }
}

function widget(template, cost) {
  return {
    validate: value => validateWidget(widgetValue(value, template)),
    mount: mountWidget,
    cost,
  }
}

function chartCost(value) {
  const cells = value.labels.length * value.series.length
  const lengths = strings => strings.reduce((total, item) => total + item.length, 0)
  return {
    items: cells + value.labels.length + value.series.length + 12,
    chars: 32 * cells + lengths(value.labels) + lengths(value.series.map(series => series.name))
      + 2 * value.title.length + 2 * (value.unit?.length ?? 0) + (value.source?.length ?? 0),
  }
}

export const customComponents = new Map([
  ['Chart', { validate: validateChart, mount: mountChart, cost: chartCost }],
  ['DataTable', {
    validate: validateChart, cost: chartCost,
    mount: (root, value, ctx) => mountChart(root, value, { ...ctx, tableOnly: true }),
  }],
  ['Mortgage', widget('mortgage', () => ({ items: 96, chars: 2048 }))],
  ['SeatMap', widget('seats', value => ({
    items: 24 + value.rows.length * (value.rows[0].length + 3),
    chars: 512 + 2 * value.title.length + value.session.length + (value.source?.length ?? 0)
      + 128 * value.rows.length * value.rows[0].length,
  }))],
])
