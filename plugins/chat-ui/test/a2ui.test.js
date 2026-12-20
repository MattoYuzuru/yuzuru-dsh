import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { mountA2UI, validateA2UI } from '../src/a2ui.js'

const catalogId = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json'
const at = path => ({ '@path': path })
const message = (operation, payload) => ({ version: '1.0', [operation]: { surfaceId: 'form', ...payload } })
const create = (components, dataModel = {}) => message('createSurface', { catalogId, components, dataModel })
const text = (id, text) => ({ id, component: 'Text', text })
const column = (id, ...children) => ({ id, component: 'Column', children })
const button = (id, name, extra = {}) => ({ id, component: 'Button', child: `${id}_label`, action: { event: { name, ...extra } } })

// A minimal DOM double for inspecting rendered values and dispatching native EventTarget events.
class Node extends EventTarget {
  children = []
  attributes = new Map()
  style = { setProperty: (key, value) => { this.style[key] = value } }
  value = ''
  text = ''

  constructor(tagName, ownerDocument) {
    super()
    this.tagName = tagName
    this.ownerDocument = ownerDocument
  }
  append(...children) {
    for (const child of children) {
      if (child.tagName === '#fragment') {
        this.append(...child.children)
        child.children = []
      } else {
        child.parent = this
        this.children.push(child)
      }
    }
  }
  get childNodes() { return this.children }
  get valueAsNumber() { return Number(this.value) }
  replaceChildren(...children) {
    this.children = []
    this.text = ''
    this.append(...children)
  }
  set textContent(value) {
    this.replaceChildren()
    this.text = value
  }
  get textContent() { return this.text + this.children.map(child => child.textContent).join('') }
  setAttribute(name, value) { this.attributes.set(name, value) }
  removeAttribute(name) { this.attributes.delete(name) }
  focus() { this.ownerDocument.activeElement = this }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this) }
  after(node) {
    node.parent = this.parent
    this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, node)
  }
  insert(tag) { const node = this.ownerDocument.createElement(tag); this.append(node); return node }
  createTHead() { return this.insert('thead') }
  createTBody() { return this.insert('tbody') }
  insertRow() { return this.insert('tr') }
  insertCell() { return this.insert('td') }
}

function dom(defaultView) {
  const doc = {
    createElement: tag => new Node(tag, doc),
    createDocumentFragment: () => new Node('#fragment', doc),
    activeElement: null,
    defaultView,
  }
  return doc.createElement('root')
}

function find(node, predicate) {
  if (predicate(node)) return node
  for (const child of node.children) {
    const result = find(child, predicate)
    if (result) return result
  }
}

const control = (root, type) => find(root, node => node.tagName === 'input' && node.type === type)
const shownButton = (root, label) => find(root, node => node.tagName === 'button' && node.textContent === label)
const dispatch = (node, type) => node.dispatchEvent(new Event(type))

function form() {
  return create([
    column('root', 'readback', 'name', 'level', 'enabled', 'save', 'reply'),
    text('readback', at('/name')),
    { id: 'name', component: 'TextField', label: 'Имя', value: at('/name') },
    { id: 'level', component: 'Slider', label: 'Уровень', min: 0, max: 100, steps: 100, value: at('/level') },
    { id: 'enabled', component: 'Checkbox', label: 'Показывать', value: at('/enabled') },
    { ...button('save', 'save'), '@accessibility': { label: 'Дальше' } }, text('save_label', 'Дальше'),
    button('reply', 'reply', { userMessage: 'Обсудим форму', context: { 'Имя': at('/name'), 'Уровень': at('/level') } }),
    text('reply_label', 'Обсудить'),
  ], { name: 'Казань', level: 1, enabled: false, private: 'Не включать в черновик' })
}

test('validates inline creation and batches with forward references, replacements, and deletion', () => {
  assert.doesNotThrow(() => validateA2UI(form()))
  const root = dom()
  const stream = [
    message('createSurface', { catalogId }),
    message('updateComponents', { components: [column('root', 'selected', 'deleted')] }),
    message('updateComponents', { components: [text('selected', 'Старый текст'), text('deleted', at('/remove'))] }),
    message('updateDataModel', { value: { 'first/last': { '~name': 'Первое значение' }, remove: 'Удаляемый текст' } }),
    message('updateComponents', { components: [text('selected', at('/first~1last/~0name'))] }),
    message('updateDataModel', { path: '/first~1last/~0name', value: 'Новое значение' }),
    message('updateDataModel', { path: '/remove', value: null }),
    { version: '1.0', createSurface: { surfaceId: 'removed', catalogId, components: [text('root', 'Скрытый текст')] } },
    { version: '1.0', deleteSurface: { surfaceId: 'removed' } },
  ]
  const cleanup = mountA2UI(root, stream)
  assert.equal(root.children[1].textContent, 'Новое значениеЧерновик для чатаПеренести в чатОтмена')
  cleanup()
  assert.equal(root.children.length, 0)
  mountA2UI(root, [form(), message('deleteSurface', {})])
  assert.equal(root.children.length, 0)
})

test('edits update bindings locally, explicit save restores edited fields, reply requires preview confirmation', async () => {
  const root = dom()
  const saved = []
  const drafts = []
  const cleanup = mountA2UI(root, form(), { dark: true, save: value => saved.push(value), reply: draft => drafts.push(draft) })
  assert.match(root.children[1].className, /is-dark/)
  const name = control(root, 'text')
  const slider = control(root, 'range')
  const checkbox = control(root, 'checkbox')
  assert.equal(name.value, 'Казань')
  assert.equal(slider.value, '1')
  assert.equal(checkbox.checked, false)
  const readback = find(root, node => node.className === 'a2-text' && node.textContent === 'Казань')
  name.value = 'Ижевск'
  dispatch(name, 'input')
  assert.equal(readback.textContent, 'Ижевск')
  for (let n = 1; n <= 100; n++) {
    slider.value = String(n)
    dispatch(slider, 'input')
  }
  checkbox.checked = true
  dispatch(checkbox, 'change')
  assert.deepEqual(saved, [])
  assert.deepEqual(drafts, [])
  const saveButton = shownButton(root, 'Сохранить поля')
  assert.equal(shownButton(root, 'Дальше'), undefined)
  assert.equal(saveButton.attributes.get('aria-label'), undefined)
  dispatch(saveButton, 'click')
  await Promise.resolve()
  assert.deepEqual(saved, [{ a2ui: 1, edits: [
    { surfaceId: 'form', componentId: 'name', value: 'Ижевск' },
    { surfaceId: 'form', componentId: 'level', value: 100 },
    { surfaceId: 'form', componentId: 'enabled', value: true },
  ] }])
  const reply = shownButton(root, 'Обсудить')
  dispatch(reply, 'click')
  const preview = find(root, node => node.className === 'a2-confirm')
  assert.equal(preview.hidden, false)
  assert.deepEqual(drafts, [])
  assert.match(preview.textContent, /Ижевск/)
  assert.doesNotMatch(preview.textContent, /Не включать/)
  dispatch(shownButton(root, 'Перенести в чат'), 'click')
  dispatch(shownButton(root, 'Перенести в чат'), 'click')
  assert.deepEqual(drafts, ['Обсудим форму\n\n{\n  "Имя": "Ижевск",\n  "Уровень": 100\n}'])
  cleanup()
  dispatch(reply, 'click')
  assert.equal(drafts.length, 1)
  const restored = dom()
  mountA2UI(restored, form(), { state: saved[0] })
  assert.equal(control(restored, 'text').value, 'Ижевск')
  assert.equal(control(restored, 'range').value, '100')
  assert.equal(control(restored, 'checkbox').checked, true)
})

test('accepts only the narrow Checkbox alias and does not mutate the source', () => {
  const value = form()
  const checkbox = value.createSurface.components.find(component => component.id === 'enabled')
  mountA2UI(dom(), value)
  assert.equal(checkbox.component, 'Checkbox')
  checkbox.component = 'checkbox'
  assert.throws(() => validateA2UI(value), /недопустимое сообщение/)
})

test('treats text as text and rejects unsupported versions, function calls, and catalogs', () => {
  const root = dom()
  mountA2UI(root, create([text('root', '<img src=https://example.com/>')]))
  assert.equal(find(root, node => node.tagName === 'img'), undefined)
  assert.match(root.children[1].textContent, /<img src=https:\/\/example.com\/>/)
  assert.throws(() => validateA2UI({ ...form(), version: 'v1.0' }), /версию 1\.0/)
  assert.throws(() => validateA2UI(message('callRendererFunction', { functionCall: { '@call': 'openUrl' } })), /недопустимое сообщение/)
  assert.throws(() => validateA2UI(create([text('root', { '@call': 'openUrl', args: {} })])), /недопустимое сообщение/)
  assert.throws(() => validateA2UI(message('createSurface', { catalogId: 'https://other.invalid/catalog.json' })), /недопустимое сообщение/)
  assert.throws(() => validateA2UI(message('createSurface', { components: [text('root', 'Текст')] })), /не указан каталог/)
  assert.doesNotThrow(() => validateA2UI(message('createSurface', { components: [{ ...text('root', 'Текст'), '@catalogId': catalogId }] })))
  const unsafe = form()
  unsafe.createSurface.sendDataModel = true
  assert.throws(() => validateA2UI(unsafe), /недопустимое сообщение/)
  const functionAction = form()
  functionAction.createSurface.components.find(component => component.id === 'reply').action = { functionCall: { '@call': 'openUrl' } }
  assert.throws(() => validateA2UI(functionAction), /недопустимое сообщение/)
})

test('rejects invalid graphs, data paths, and exhausted budgets', () => {
  assert.throws(() => validateA2UI(create([column('root', 'a'), column('a', 'root')])), /цикл/)
  assert.throws(() => validateA2UI(create([column('root', 'missing')])), /неизвестный компонент/)
  assert.throws(() => validateA2UI(create([column('root', 'a', 'a'), text('a', 'Текст')])), /несколько раз/)
  assert.throws(() => validateA2UI(create([text('a', 'Текст')])), /нет корневого компонента/)
  assert.throws(() => validateA2UI(create([text('root', 'Текст'), text('root', 'Дубликат')])), /повторяется компонент/)
  assert.throws(() => validateA2UI([form(), form()]), /уже создана/)
  assert.throws(() => validateA2UI(message('deleteSurface', {})), /неизвестная поверхность/)
  assert.throws(() => validateA2UI([form(), message('updateDataModel', { path: '/__proto__/x', value: 0 })]), /недопустимое сообщение/)
  assert.throws(() => validateA2UI([form(), message('updateDataModel', { path: '/bad~3', value: 0 })]), /недопустимое сообщение/)
  assert.throws(() => validateA2UI([create([text('root', 'Текст')], { rows: [] }), message('updateDataModel', { path: '/rows/100000', value: 0 })]), /границы массива/)
  assert.throws(() => validateA2UI(create([text('root', 'a'.repeat(100001))])), /слишком много текста/)
  const deepTree = [column('root', 'n1'), ...Array.from({ length: 20 }, (_, i) => column(`n${i + 1}`, `n${i + 2}`)), text('n21', 'Текст')]
  assert.throws(() => validateA2UI(create(deepTree)), /слишком глубокое/)
})

test('presents keyboard-selectable tabs with independent radio groups and an accessible label', () => {
  const root = dom()
  mountA2UI(root, create([
    { id: 'root', component: 'Tabs', tabs: [{ title: 'Выбор', child: 'choice' }, { title: 'Пояснение', child: 'details' }] },
    { id: 'choice', component: 'ChoicePicker', label: 'Пункт', options: [{ label: 'Первый', value: 'one' }, { label: 'Второй', value: 'two' }],
      value: at('/selected'), '@accessibility': { label: 'Тема разговора' } },
    text('details', '# Подробности'),
  ], { selected: ['one'] }))
  const first = shownButton(root, 'Выбор')
  const second = shownButton(root, 'Пояснение')
  assert.equal(first.attributes.get('aria-selected'), 'true')
  const right = new Event('keydown', { cancelable: true })
  right.key = 'ArrowRight'
  first.dispatchEvent(right)
  assert.equal(second.attributes.get('aria-selected'), 'true')
  assert.equal(root.ownerDocument.activeElement, second)
  assert.equal(find(root, node => node.tagName === 'h1').textContent, 'Подробности')
  const picker = find(root, node => node.tagName === 'fieldset')
  assert.equal(picker.attributes.get('aria-label'), 'Тема разговора')
  assert.equal(control(root, 'radio').checked, true)
})

test('rejects bound and literal values that cannot be represented by their controls', () => {
  const invalid = [
    ['level', 101], ['level', -1], ['level', 1.5], ['level', '10'],
    ['enabled', 'false'], ['enabled', null],
    ['name', 'a'.repeat(2049)], ['name', 'Две\nстроки'], ['name', 123],
  ]
  for (const [field, value] of invalid) {
    const input = form()
    input.createSurface.dataModel[field] = value
    assert.throws(() => validateA2UI(input), new RegExp(`недопустимое значение поля «${field}»`))
  }
  assert.throws(() => validateA2UI([form(), message('updateDataModel', { path: '/enabled', value: 'false' })]), /недопустимое значение поля/)
  assert.throws(() => validateA2UI(create([{ id: 'root', component: 'Slider', max: 10, value: 11 }])), /недопустимое значение поля/)
  assert.throws(() => validateA2UI(create([{ id: 'root', component: 'TextField', label: 'Число', variant: 'number', value: 'не число' }])), /недопустимое значение поля/)
  const picker = { id: 'root', component: 'ChoicePicker', options: [{ label: 'Раз', value: 'one' }], value: at('/selected') }
  assert.throws(() => validateA2UI(create([picker], { selected: ['other'] })), /недопустимое значение поля/)
  assert.throws(() => validateA2UI(create([picker], { selected: ['one', 'one'] })), /недопустимое значение поля/)
})

test('coherent bindings share edits and reject overlapping or incompatible fields', () => {
  const name = { id: 'name', component: 'TextField', label: 'Имя', value: at('/name') }
  const bindingPair = (second, dataModel) => create([column('root', 'name', 'copy'), name, { ...name, ...second, id: 'copy' }], dataModel)
  const root = dom()
  mountA2UI(root, bindingPair({}, { name: 'Казань' }))
  const controls = root.children[1].children[0].children[0].children.map(label => label.children[1])
  controls[0].value = 'Ижевск'
  dispatch(controls[0], 'input')
  assert.deepEqual(controls.map(control => control.value), ['Ижевск', 'Ижевск'])
  assert.throws(() => validateA2UI(bindingPair({ component: 'CheckBox' }, {})), /несовместимые привязки/)
  assert.throws(() => validateA2UI(bindingPair({ variant: 'longText' }, {})), /несовместимые привязки/)
  assert.throws(() => validateA2UI(bindingPair({ value: at('/name/first') }, {})), /несовместимые привязки/)
  assert.throws(() => validateA2UI(bindingPair({ value: at('/details/title') }, { details: false })), /нет дочерних полей/)
})

test('draft context includes the same slider value and checkbox default shown by the form', () => {
  const value = create([
    column('root', 'level', 'enabled', 'reply'),
    { id: 'level', component: 'Slider', label: 'Уровень', min: 1, max: 3, steps: 4, value: at('/level') },
    { id: 'enabled', component: 'CheckBox', label: 'Включено', value: at('/enabled') },
    button('reply', 'reply', { userMessage: 'Обсудим', context: { level: at('/level'), enabled: at('/enabled') } }),
    text('reply_label', 'Обсудить'),
  ], { level: 2.5 })
  const root = dom()
  const sent = []
  mountA2UI(root, value, { reply: draft => sent.push(draft) })
  const slider = control(root, 'range')
  assert.equal(slider.value, '3')
  assert.equal(slider.attributes.get('aria-valuetext'), '2,5')
  assert.equal(control(root, 'checkbox').checked, false)
  dispatch(shownButton(root, 'Обсудить'), 'click')
  dispatch(shownButton(root, 'Перенести в чат'), 'click')
  assert.deepEqual(sent, ['Обсудим\n\n{\n  "level": 2.5,\n  "enabled": false\n}'])
  slider.value = '4'
  dispatch(slider, 'input')
  dispatch(shownButton(root, 'Обсудить'), 'click')
  dispatch(shownButton(root, 'Перенести в чат'), 'click')
  assert.equal(sent[1], 'Обсудим\n\n{\n  "level": 3,\n  "enabled": false\n}')
})

const localCatalog = 'local.dsh:chat-ui/v1'
const local = components => message('createSurface', { catalogId: localCatalog, components })
const mortgage = { priceRub: 8_000_000, downRub: 2_000_000, annualPct: 12, years: 20 }
const seats = { title: 'Пробный сеанс', session: '18:30', priceRub: 500, limit: 2, rows: ['.x..'] }
const chart = { type: 'bar', title: 'Продажи', labels: ['Июнь'], series: [{ name: 'План', data: [25] }], unit: 'шт.', source: 'Пример' }
const custom = (id, component, value) => ({ id, component, value })

test('regenerates the standalone validator from the pinned upstream protocol and local catalog', () => {
  const compile = fileURLToPath(new URL('../scripts/a2ui-compile.mjs', import.meta.url))
  execFileSync(process.execPath, [compile, '--check'])
})

test('accepts custom components only in their registered catalog and validates renderer payloads on every update', () => {
  const root = custom('root', 'Mortgage', mortgage)
  assert.doesNotThrow(() => validateA2UI(local([root])))
  assert.doesNotThrow(() => validateA2UI(create([{ ...root, '@catalogId': localCatalog }])))
  assert.throws(() => validateA2UI(create([root])), /отсутствует в выбранном каталоге/)
  assert.throws(() => validateA2UI(local([{ ...root, '@catalogId': catalogId }])), /отсутствует в выбранном каталоге/)
  assert.throws(() => validateA2UI(local([custom('root', 'Mortgage', { ...mortgage, years: 0 })])), /срок ипотеки/)
  assert.throws(() => validateA2UI(local([custom('root', 'Mortgage', { ...mortgage, template: 'seats' })])), /определяются типом/)
  assert.throws(() => validateA2UI(local([custom('root', 'SeatMap', { ...seats, rows: ['..y'] })])), /символы ряда/)
  const invalidChart = custom('root', 'Chart', { ...chart, series: [{ name: 'План', data: [] }] })
  assert.throws(() => validateA2UI([
    local([root]),
    message('updateComponents', { components: [invalidChart] }),
    message('deleteSurface', {}),
  ]), /по одному значению/)
  assert.throws(() => validateA2UI(local([custom('root', 'DataTable', { dataset: 'https://other.invalid/data' })])), /набор данных/i)
})

test('composes the chart, table and mortgage renderers in one surface and disposes them', () => {
  let observed = 0
  let disconnected = 0
  const root = dom({ ResizeObserver: class {
    observe() { observed++ }
    disconnect() { disconnected++ }
  } })
  const cleanup = mountA2UI(root, local([
    column('root', 'plot', 'table', 'mortgage'),
    custom('plot', 'Chart', chart),
    custom('table', 'DataTable', { dataset: 'demo-monthly' }),
    custom('mortgage', 'Mortgage', mortgage),
  ]), { dark: true })
  const cards = root.children[1].children[0].children[0].children
  assert.match(cards[0].textContent, /Продажи/)
  assert.equal(find(cards[0], node => node.tagName === 'table'), undefined)
  assert.ok(find(cards[1], node => node.tagName === 'table'))
  assert.equal(find(cards[1], node => node.className === 'iui-chart-actions').hidden, true)
  assert.match(cards[2].textContent, /Ипотечный калькулятор/)
  assert.equal(observed, 1)
  cleanup()
  assert.equal(disconnected, 1)
  assert.equal(root.children.length, 0)
})

test('saves and restores a single seat map without persisting form edits or the other map', async () => {
  const stream = local([
    column('root', 'name', 'seatsA', 'seatsB'),
    { id: 'name', component: 'TextField', label: 'Имя', value: 'Казань' },
    custom('seatsA', 'SeatMap', seats),
    custom('seatsB', 'SeatMap', seats),
  ])
  const states = []
  const root = dom()
  mountA2UI(root, stream, { save: value => states.push(value) })
  const name = control(root, 'text')
  name.value = 'Ижевск'
  dispatch(name, 'input')
  const widgetPanels = node => node.children[1].children[0].children[0].children.slice(1)
  const seatButton = node => find(node, child => child.title === 'Ряд 1, место 1')
  const [first, second] = widgetPanels(root)
  dispatch(seatButton(first), 'click')
  dispatch(shownButton(first, 'Запомнить выбор'), 'click')
  await Promise.resolve()
  assert.equal(seatButton(second).attributes.get('aria-pressed'), 'false')
  assert.deepEqual(states, [{
    a2ui: 1,
    edits: [],
    widgets: [{ surfaceId: 'form', componentId: 'seatsA', state: { selected: [0] } }],
  }])
  const restored = dom()
  mountA2UI(restored, stream, { state: states[0] })
  assert.equal(control(restored, 'text').value, 'Казань')
  assert.deepEqual(widgetPanels(restored).map(panel => seatButton(panel).attributes.get('aria-pressed')), ['true', 'false'])
})

test('chart preferences carry forward only explicitly saved fields from each surface', async () => {
  const value = [
    local([
      column('root', 'name', 'plot', 'save'),
      { id: 'name', component: 'TextField', label: 'Имя', value: 'Казань' },
      custom('plot', 'Chart', chart),
      button('save', 'save'), text('save_label', 'Запомнить'),
    ]),
    message('createSurface', {
      surfaceId: 'other', catalogId,
      components: [{ id: 'root', component: 'TextField', label: 'Код', value: '' }],
    }),
  ]
  const states = []
  const root = dom()
  mountA2UI(root, value, { save: state => states.push(state) })
  const [first, second] = root.children[1].children
  const name = control(first, 'text')
  const code = control(second, 'text')
  name.value = 'Ижевск'
  code.value = 'Черновик'
  dispatch(name, 'input')
  dispatch(code, 'input')
  dispatch(shownButton(first, 'Таблица'), 'click')
  assert.deepEqual(states[0].edits, [])
  assert.equal(states[0].widgets[0].state.view, 'table')

  dispatch(shownButton(first, 'Сохранить поля'), 'click')
  name.value = 'Пермь'
  dispatch(name, 'input')
  await Promise.resolve()
  const committed = [{ surfaceId: 'form', componentId: 'name', value: 'Ижевск' }]
  assert.deepEqual(states[1].edits, committed)
  dispatch(shownButton(first, 'График'), 'click')
  assert.deepEqual(states[2].edits, committed)
  assert.equal(states[2].widgets[0].state.view, 'chart')

  const restored = dom()
  mountA2UI(restored, value, { state: states[2], save: state => states.push(state) })
  const [restoredFirst, restoredSecond] = restored.children[1].children
  assert.equal(control(restoredFirst, 'text').value, 'Ижевск')
  assert.equal(control(restoredSecond, 'text').value, '')
  dispatch(shownButton(restoredFirst, 'Таблица'), 'click')
  assert.deepEqual(states[3].edits, committed)
})

test('rejects repeated data binding expansion and aggregate chart work before mounting DOM', () => {
  const root = { get ownerDocument() { assert.fail('Budget must be checked before accessing the DOM') } }
  const large = 'а'.repeat(26_000)
  const pick = {
    id: 'choices', component: 'ChoicePicker',
    options: Array.from({ length: 4 }, (_, n) => ({ label: at('/label'), value: String(n) })),
    value: ['1'], filterable: true,
  }
  const bindings = create([column('root', 'choices'), pick], { label: large })
  assert.throws(() => mountA2UI(root, bindings), /лимит отображаемых данных/)
  const canvasIds = Array.from({ length: 9 }, (_, n) => `plot${n}`)
  assert.throws(() => mountA2UI(root, local([
    column('root', ...canvasIds),
    ...canvasIds.map(id => custom(id, 'Chart', { dataset: 'demo-monthly' })),
  ])), /лимит отображаемых данных/)
  const denseChart = {
    ...chart, labels: Array.from({ length: 100 }, (_, n) => String(n)),
    series: Array.from({ length: 10 }, (_, n) => ({ name: String(n), data: Array(100).fill(1) })),
  }
  const tableIds = ['first', 'second', 'third', 'fourth']
  assert.throws(() => mountA2UI(root, local([
    column('root', ...tableIds),
    ...tableIds.map(id => custom(id, 'DataTable', denseChart)),
  ])), /лимит отображаемых данных/)
})

test('unsupported and unavailable events use renderer status messages', () => {
  const root = dom()
  mountA2UI(root, create([
    column('root', 'book', 'reply'),
    button('book', 'book', { userMessage: 'Бронь подтверждена' }), text('book_label', 'Забронировать'),
    button('reply', 'reply', { userMessage: 'Сообщение отправлено' }), text('reply_label', 'Обсудить'),
  ]))
  const status = find(root, node => node.className === 'a2-status')
  dispatch(shownButton(root, 'Забронировать'), 'click')
  assert.equal(status.textContent, 'Это действие не поддерживается.')
  dispatch(shownButton(root, 'Обсудить'), 'click')
  assert.equal(status.textContent, 'Перенос черновика в чат недоступен.')
  assert.equal(find(root, node => node.className === 'a2-confirm').hidden, true)
})

test('small slider values remain nonzero in readback, accessibility and draft context', () => {
  const root = dom()
  const drafts = []
  mountA2UI(root, create([
    column('root', 'readback', 'slider', 'reply'),
    text('readback', at('/amount')),
    { id: 'slider', component: 'Slider', max: 1e-8, value: at('/amount') },
    button('reply', 'reply', { userMessage: 'Стоимость', context: { amount: at('/amount') } }), text('reply_label', 'Обсудить'),
  ], { amount: 1e-10 }), { reply: draft => drafts.push(draft) })
  const readback = find(root, node => node.className === 'a2-text').textContent
  assert.equal(Number(readback), 1e-10)
  assert.equal(control(root, 'range').attributes.get('aria-valuetext'), readback)
  dispatch(shownButton(root, 'Обсудить'), 'click')
  dispatch(shownButton(root, 'Перенести в чат'), 'click')
  assert.equal(JSON.parse(drafts[0].split('\n\n')[1]).amount, 1e-10)
})

test('oversized expanded reply context leaves the preview closed', () => {
  const root = dom()
  mountA2UI(root, create([
    button('root', 'reply', { userMessage: 'Обсудим', context: { first: at('/value'), second: at('/value') } }),
    text('root_label', 'Обсудить'),
  ], { value: 'а'.repeat(2500) }), { reply: () => assert.fail('An oversized draft must stay local') })
  dispatch(shownButton(root, 'Обсудить'), 'click')
  assert.equal(find(root, node => node.className === 'a2-confirm').hidden, true)
  assert.equal(find(root, node => node.className === 'a2-status').textContent, 'Слишком много данных для черновика.')
})
