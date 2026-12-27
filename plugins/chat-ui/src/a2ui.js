import localCatalog from './a2ui-catalog.json' with { type: 'json' }
import { customComponents } from './a2ui-widgets.js'

const BASIC = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json'
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const MAX_COMPONENTS = 128
const MAX_EDITS = 128
const MAX_INPUT = 2048
const MAX_DRAFT = 4096
const MAX_RENDERED_CHARS = 262144
const MAX_RENDERED_ITEMS = 6000
const MAX_WIDGETS = 16
const MAX_ACTIVE_CHARTS = 8
const MAX_NUMBER_CHARS = 32
const numberFormat = new Intl.NumberFormat('ru', { maximumSignificantDigits: 17 })
const scientificFormat = new Intl.NumberFormat('ru', { notation: 'scientific', maximumSignificantDigits: 17 })
let nextMount = 0

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const string = value => typeof value === 'string'
const bool = value => typeof value === 'boolean'
const finite = value => Number.isFinite(value)
const options = (...values) => value => values.includes(value)
const id = value => string(value) && value.length <= 96 && /^[_\p{XID_Start}][_\p{XID_Continue}]*$/u.test(value)
const surfaceId = value => string(value) && value.length > 0 && value.length <= 96
const list = (item, min = 0, max = 64) => value => Array.isArray(value) && value.length >= min && value.length <= max && value.every(item)
const catalog = value => value === BASIC || value === localCatalog.catalogId

function pointer(value, root = true) {
  if (!string(value) || value.length > 512 || /~(?![01])/.test(value)) return null
  if (root && (value === '' || value === '/')) return []
  if (!value.startsWith('/')) return null
  const parts = value.slice(1).split('/').map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'))
  return parts.length <= 20 && parts.every(part => !UNSAFE_KEYS.has(part)) ? parts : null
}

function binding(value) {
  return record(value) && Object.keys(value).length === 1 && Object.hasOwn(value, '@path') && pointer(value['@path']) !== null
}

const dynamic = validate => value => validate(value) || binding(value)
const textValue = dynamic(string)
const align = options('start', 'center', 'end', 'stretch')
const justify = options('start', 'center', 'end', 'spaceBetween', 'spaceAround', 'spaceEvenly', 'stretch')

function shape(required, optional = {}) {
  return value => record(value) && Object.entries(required).every(([key, check]) => Object.hasOwn(value, key) && check(value[key])) &&
    Object.entries(value).every(([key, item]) => Object.hasOwn(required, key) || (Object.hasOwn(optional, key) && optional[key](item)))
}

const accessibility = shape({}, { label: textValue, description: textValue, live: options('off', 'polite', 'assertive'), hidden: dynamic(bool) })
const eventContext = value => record(value) && Object.keys(value).length <= 16 && Object.entries(value).every(([key, item]) =>
  !key.startsWith('@') && item !== null && (!record(item) || binding(item) || Object.keys(item).every(prop => !prop.startsWith('@'))))
const action = shape({ event: shape({ name: id }, { userMessage: textValue, context: eventContext }) })
const choiceOption = shape({ label: textValue, value: string })
const tab = shape({ title: textValue, child: id })
const componentSchemas = {
  Text: [{ text: textValue }, { variant: options('body', 'caption') }],
  Row: [{ children: list(id) }, { align, justify }],
  Column: [{ children: list(id) }, { align, justify }],
  List: [{ children: list(id) }, { align, direction: options('horizontal', 'vertical') }],
  Card: [{ child: id }],
  Divider: [{}, { axis: options('horizontal', 'vertical') }],
  Button: [{ child: id, action }, { variant: options('default', 'primary', 'borderless') }],
  TextField: [{ label: textValue, value: textValue }, { placeholder: textValue, variant: options('shortText', 'longText', 'number') }],
  Slider: [{ max: finite, value: dynamic(finite) }, { label: textValue, min: finite, steps: value => Number.isSafeInteger(value) && value > 0 && value <= 10000 }],
  CheckBox: [{ label: textValue, value: dynamic(bool) }],
  ChoicePicker: [{ options: list(choiceOption, 1, 48), value: dynamic(list(string)) }, {
    label: textValue, variant: options('mutuallyExclusive', 'multipleSelection'), displayStyle: options('checkbox', 'chips'), filterable: bool,
  }],
  Tabs: [{ tabs: list(tab, 1, 16) }],
}
const commonComponent = { '@catalogId': catalog, '@accessibility': accessibility, weight: value => finite(value) && value >= 0 }
const componentValidators = new Map(Object.entries(componentSchemas).map(([type, [required, optional]]) => [
  type, shape({ id, component: options(type), ...required }, { ...commonComponent, ...optional }),
]))
for (const type of customComponents.keys()) {
  componentValidators.set(type, shape({ id, component: options(type), value: record }, commonComponent))
}
// Some models use this casing. Canonicalize it before component validation and rendering.
const canonicalComponent = value => value?.component === 'Checkbox' ? { ...value, component: 'CheckBox' } : value
function validComponent(value) {
  if (!record(value)) return false
  return componentValidators.get(value.component)?.(value)
}
const components = list(validComponent, 1, MAX_COMPONENTS)
const messages = new Map([
  ['createSurface', shape({ surfaceId }, { catalogId: catalog, components, dataModel: record, sendDataModel: options(false) })],
  ['updateComponents', shape({ surfaceId, components })],
  ['updateDataModel', shape({ surfaceId, value: () => true }, { path: value => pointer(value) !== null })],
  ['deleteSurface', shape({ surfaceId })],
])

function requireA2UI(condition, message) {
  if (!condition) throw new Error(`A2UI · ${message}`)
}

function checkJson(value, budget, depth = 0) {
  requireA2UI(depth <= 32 && --budget.nodes >= 0, 'превышен лимит сложности данных')
  if (string(value)) {
    budget.chars -= value.length
  } else if (Array.isArray(value)) {
    requireA2UI(value.length <= budget.nodes, 'слишком большой массив')
    for (const item of value) checkJson(item, budget, depth + 1)
  } else if (record(value)) {
    const prototype = Object.getPrototypeOf(value)
    requireA2UI(prototype === Object.prototype || prototype === null, 'ожидался JSON-объект')
    for (const [key, item] of Object.entries(value)) {
      requireA2UI(!UNSAFE_KEYS.has(key), 'недопустимый ключ данных')
      budget.chars -= key.length
      checkJson(item, budget, depth + 1)
    }
  } else {
    requireA2UI(value === null || bool(value) || finite(value), 'ожидалось значение JSON')
  }
  requireA2UI(budget.chars >= 0, 'слишком много текста')
}

function readPath(model, parts) {
  for (const part of parts) {
    if (model === null || typeof model !== 'object' || !Object.hasOwn(model, part)) return undefined
    if (Array.isArray(model) && !arrayIndex(model, part)) return undefined
    model = model[part]
  }
  return model
}

function arrayIndex(array, key) {
  return /^(0|[1-9]\d*)$/.test(key) && Number(key) <= array.length
}

function changePath(model, parts, value, strict = false) {
  if (!parts.length) return value
  const [key, ...rest] = parts
  if (Array.isArray(model)) requireA2UI(arrayIndex(model, key), 'путь выходит за границы массива')
  if (!record(model) && !Array.isArray(model)) {
    if (value === null) return model
    requireA2UI(!strict || model === undefined, 'путь к полю проходит через значение, у которого нет дочерних полей')
    model = {}
  }
  const previous = Object.hasOwn(model, key) ? model[key] : undefined
  const next = rest.length ? changePath(previous, rest, value, strict) : value
  if (next === undefined) return model
  const result = Array.isArray(model) ? model.slice() : { ...model }
  if (!rest.length && value === null) {
    if (Array.isArray(result)) result.splice(Number(key), 1)
    else delete result[key]
  } else {
    result[key] = next
  }
  return result
}

function childrenOf(component) {
  if (component.tabs) return component.tabs.map(tab => tab.child)
  if (component.child) return [component.child]
  return component.children ?? []
}

function checkTree(surface) {
  const { definitions } = surface
  requireA2UI(definitions.has('root'), `нет корневого компонента у поверхности «${surface.id}»`)
  const heights = new Map()
  const visiting = new Set()
  function height(key) {
    if (heights.has(key)) return heights.get(key)
    requireA2UI(definitions.has(key), `ссылка на неизвестный компонент «${key}»`)
    requireA2UI(!visiting.has(key), `цикл в дереве у компонента «${key}»`)
    visiting.add(key)
    const level = 1 + Math.max(0, ...childrenOf(definitions.get(key)).map(height))
    visiting.delete(key)
    requireA2UI(level <= 20, 'дерево компонентов слишком глубокое')
    heights.set(key, level)
    return level
  }
  const reachable = new Set()
  function checkParents(key) {
    requireA2UI(!reachable.has(key), `компонент «${key}» указан несколько раз в дереве`)
    reachable.add(key)
    childrenOf(definitions.get(key)).forEach(checkParents)
  }
  for (const [key, component] of definitions) {
    height(key)
    if (component.component === 'Button') {
      requireA2UI(definitions.get(component.child).component === 'Text', 'у кнопки должен быть текстовый компонент')
    }
  }
  checkParents('root')
  surface.reachable = reachable
}

function setComponents(surface, entries) {
  const ids = new Set()
  for (const component of entries) {
    const catalogId = component['@catalogId'] ?? surface.catalog
    requireA2UI(catalogId, `у компонента «${component.id}» не указан каталог`)
    const custom = customComponents.get(component.component)
    if (custom) {
      requireA2UI(catalogId === localCatalog.catalogId, `компонент «${component.component}» отсутствует в выбранном каталоге`)
      surface.customValues.set(component.id, custom.validate(component.value))
    } else surface.customValues.delete(component.id)
    requireA2UI(!ids.has(component.id), `повторяется компонент «${component.id}»`)
    ids.add(component.id)
    if (component.component === 'Slider') {
      const min = component.min ?? 0
      requireA2UI(component.max > min && finite(component.max - min) && (!component.steps || (component.max - min) / component.steps > 0), 'недопустимый диапазон ползунка')
    }
    if (component.component === 'ChoicePicker') {
      requireA2UI(new Set(component.options.map(option => option.value)).size === component.options.length, 'повторяется значение варианта выбора')
    }
    if (['TextField', 'Slider', 'CheckBox', 'ChoicePicker'].includes(component.component) && binding(component.value)) {
      requireA2UI(pointer(component.value['@path']).length > 0, 'поле должно быть связано со значением внутри модели')
    }
    surface.definitions.set(component.id, component)
  }
  requireA2UI(surface.definitions.size <= MAX_COMPONENTS, 'слишком много компонентов')
}

function buildSurfaces(input, { validate = true } = {}) {
  if (validate) checkJson(input, { nodes: 10000, chars: 262144 })
  const stream = Array.isArray(input) ? input : [input]
  if (validate) requireA2UI(stream.length > 0 && stream.length <= 64, 'ожидалось от 1 до 64 сообщений')
  const surfaces = new Map()
  for (const [index, envelope] of stream.entries()) {
    if (validate) requireA2UI(record(envelope) && envelope.version === '1.0' && Object.keys(envelope).length === 2, `сообщение ${index + 1} должно содержать версию 1.0 и одну операцию`)
    const command = Object.keys(envelope).find(key => key !== 'version')
    const payload = envelope[command]
    const message = Array.isArray(payload?.components)
      ? { ...payload, components: payload.components.map(canonicalComponent) }
      : payload
    if (validate) requireA2UI(messages.get(command)?.(message), `недопустимое сообщение ${index + 1} (${command})`)
    const key = message.surfaceId
    if (command === 'createSurface') {
      if (validate) requireA2UI(!surfaces.has(key) && surfaces.size < 8, 'поверхность уже создана или исчерпан лимит поверхностей')
      const surface = {
        id: key, catalog: message.catalogId, definitions: new Map(), fields: new Map(), customValues: new Map(),
        data: message.dataModel ?? {}, edits: new Map(), committedEdits: new Map(), widgets: new Map(), changes: [],
      }
      if (message.components) setComponents(surface, message.components)
      surfaces.set(key, surface)
    } else {
      const surface = surfaces.get(key)
      if (validate) requireA2UI(surface, `неизвестная поверхность «${key}»`)
      if (command === 'updateComponents') setComponents(surface, message.components)
      if (command === 'updateDataModel') surface.data = changePath(surface.data, pointer(message.path ?? '/'), message.value)
      if (command === 'deleteSurface') surfaces.delete(key)
    }
  }
  for (const surface of surfaces.values()) {
    if (validate) {
      checkTree(surface)
    } else {
      const reachable = new Set()
      const walk = (key) => {
        if (!surface.definitions.has(key) || reachable.has(key)) return
        reachable.add(key)
        childrenOf(surface.definitions.get(key)).forEach(walk)
      }
      walk('root')
      surface.reachable = reachable
    }
    prepareFields(surface, validate)
  }
  if (validate) checkRenderBudget(surfaces)
  return surfaces
}

function checkRenderBudget(surfaces) {
  let items = 0
  let chars = 0
  let widgets = 0
  let charts = 0
  for (const surface of surfaces.values()) {
    const editablePaths = new Map()
    for (const [id, field] of surface.fields) {
      if (field.path) editablePaths.set(JSON.stringify(field.path), surface.definitions.get(id))
    }

    // Reserve room for valid future edits to displayed paths as well as the
    // already resolved data. Each display of a shared value consumes budget.
    function textSize(value) {
      if (!binding(value)) return text(value).length
      const path = pointer(value['@path'])
      const source = editablePaths.get(JSON.stringify(path))
      if (source?.component === 'TextField') return MAX_INPUT
      if (source?.component === 'Slider') return MAX_NUMBER_CHARS
      if (source?.component === 'CheckBox') return 3
      if (path.length && /^(0|[1-9]\d*)$/.test(path.at(-1))) {
        const group = editablePaths.get(JSON.stringify(path.slice(0, -1)))
        if (group?.component === 'ChoicePicker') return Math.max(...group.options.map(option => option.value.length))
      }
      return text(readPath(surface.data, path)).length
    }

    for (const key of surface.reachable) {
      const component = surface.definitions.get(key)
      const { label, description } = component['@accessibility'] ?? {}
      items++
      chars += [label, description, component.text, component.label, component.placeholder].reduce((sum, value) => sum + textSize(value), 0)
      if (component.component === 'TextField') chars += MAX_INPUT
      if (component.component === 'Slider') chars += 2 * MAX_NUMBER_CHARS
      for (const option of component.options ?? []) {
        items += 3
        chars += Math.max(textSize(option.label), option.value.length)
      }
      for (const tab of component.tabs ?? []) {
        items += 2
        chars += textSize(tab.title)
      }
      const custom = customComponents.get(component.component)
      if (custom) {
        const cost = custom.cost(surface.customValues.get(key))
        items += cost.items
        chars += cost.chars
        widgets++
        if (component.component === 'Chart') charts++
      }
      requireA2UI(items <= MAX_RENDERED_ITEMS && chars <= MAX_RENDERED_CHARS &&
        widgets <= MAX_WIDGETS && charts <= MAX_ACTIVE_CHARTS, 'превышен лимит отображаемых данных')
    }
  }
}

export function validateA2UI(value) {
  buildSurfaces(value, { validate: true })
}

function textContract(component) {
  const variant = component.variant ?? 'shortText'
  return {
    kind: variant,
    initial: '',
    valid(value) {
      if (!string(value) || value.length > MAX_INPUT) return false
      if (variant === 'longText') return !value.includes('\r')
      if (variant === 'number' && value) return /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) && finite(Number(value))
      return !/[\r\n]/.test(value)
    },
  }
}

function sliderContract(component) {
  const min = component.min ?? 0
  const { max, steps } = component
  const position = value => ((value - min) / (max - min)) * steps
  return {
    kind: JSON.stringify(['slider', min, max, steps]),
    initial: min,
    valid(value) {
      if (!finite(value) || value < min || value > max) return false
      return !steps || Math.abs(position(value) - Math.round(position(value))) <= 1e-8
    },
    toControl: value => steps ? Math.round(position(value)) : value,
    fromControl: value => !steps ? value : value === steps ? max : min + (value / steps) * (max - min),
  }
}

function choiceContract(component) {
  const choices = new Set(component.options.map(choice => choice.value))
  const max = component.variant === 'multipleSelection' ? choices.size : 1
  return {
    kind: JSON.stringify(['choice', max, [...choices].sort()]),
    initial: [],
    valid: value => Array.isArray(value) && value.length <= max && new Set(value).size === value.length && value.every(option => choices.has(option)),
  }
}

const fieldContracts = new Map([
  ['TextField', textContract],
  ['Slider', sliderContract],
  ['CheckBox', () => ({ kind: 'checkbox', initial: false, valid: bool })],
  ['ChoicePicker', choiceContract],
])

function prepareFields(surface, validate = true) {
  const bound = []
  for (const id of surface.reachable) {
    const component = surface.definitions.get(id)
    const contract = fieldContracts.get(component.component)?.(component)
    if (!contract) continue
    const path = binding(component.value) ? pointer(component.value['@path']) : null
    surface.fields.set(id, { ...contract, path })
    if (!path) {
      if (validate) requireA2UI(contract.valid(component.value), `недопустимое значение поля «${id}»`)
      continue
    }
    if (validate) {
      for (const other of bound) {
        const shared = path.slice(0, Math.min(path.length, other.path.length)).every((key, index) => key === other.path[index])
        requireA2UI(!shared || (path.length === other.path.length && contract.kind === other.kind), `несовместимые привязки полей «${other.id}» и «${id}»`)
      }
      bound.push({ id, path, kind: contract.kind })
    }
    if (surface.data === null) surface.data = {}
    const value = readPath(surface.data, path)
    if (value === undefined) surface.data = changePath(surface.data, path, contract.initial, true)
    else if (validate) requireA2UI(contract.valid(value), `недопустимое значение поля «${id}»`)
  }
}

function writeValue(surface, component, value) {
  const field = surface.fields.get(component.id)
  if (!field?.valid(value)) return false
  if (field.path) surface.data = changePath(surface.data, field.path, value, true)
  surface.edits.delete(component.id)
  surface.edits.set(component.id, value)
  return true
}

function restore(surfaces, state) {
  if (!record(state) || state.a2ui !== 1 || !Array.isArray(state.edits) || state.edits.length > MAX_EDITS) return
  for (const edit of state.edits) {
    if (!record(edit)) continue
    const surface = surfaces.get(edit.surfaceId)
    if (!surface?.reachable.has(edit.componentId)) continue
    const component = surface.definitions.get(edit.componentId)
    try {
      if (writeValue(surface, component, edit.value)) surface.committedEdits.set(component.id, edit.value)
    } catch {
      // A stale saved value can point beyond the current array.
    }
  }
  if (!Array.isArray(state.widgets) || state.widgets.length > MAX_EDITS) return
  for (const entry of state.widgets) {
    if (!record(entry) || !record(entry.state)) continue
    const surface = surfaces.get(entry.surfaceId)
    if (!surface?.reachable.has(entry.componentId)) continue
    if (!customComponents.has(surface.definitions.get(entry.componentId).component)) continue
    surface.widgets.set(entry.componentId, entry.state)
  }
}

function resolve(surface, value) {
  return binding(value) ? readPath(surface.data, pointer(value['@path'])) : value
}

function displayNumber(value) {
  const magnitude = Math.abs(value)
  return (magnitude > 0 && (magnitude < 1e-6 || magnitude >= 1e15) ? scientificFormat : numberFormat).format(value)
}

function text(value) {
  if (string(value)) return value
  if (finite(value)) return displayNumber(value)
  if (bool(value)) return value ? 'Да' : 'Нет'
  return ''
}

function boolean(value) {
  if (record(value) && bool(value.valid)) return value.valid
  if (Array.isArray(value)) return value.length > 0
  if (record(value)) return Object.keys(value).length > 0
  return Boolean(value)
}

const alignment = { start: 'flex-start', end: 'flex-end', center: 'center', stretch: 'stretch' }
const justification = { ...alignment, spaceBetween: 'space-between', spaceAround: 'space-around', spaceEvenly: 'space-evenly' }
const css = `
.dsh-a2ui{--a2-base:var(--dsw-alias-bg-layer-1,#faf9f7);--a2-text:var(--dsw-alias-label-primary,#262520);--a2-muted:var(--dsw-alias-label-secondary,#615e56);--a2-edge:var(--dsw-alias-border-l2,#dad6cc);--a2-input:var(--dsw-alias-bg-layer-0,#fff);--a2-accent:#315747;--a2-primary:#fff;--a2-radius:var(--dsw-radius-lg,14px);color:var(--a2-text);color-scheme:light;container-type:inline-size;display:grid;gap:12px;min-width:0;width:100%;font:inherit;line-height:1.45}
.dsh-a2ui.is-dark{--a2-base:var(--dsw-alias-bg-layer-1,#252823);--a2-text:var(--dsw-alias-label-primary,#f0ede4);--a2-muted:var(--dsw-alias-label-secondary,#c3c0b5);--a2-edge:var(--dsw-alias-border-l2,#4a4b41);--a2-input:var(--dsw-alias-bg-layer-0,#1d201c);--a2-accent:#abd1b7;--a2-primary:#1c3025;color-scheme:dark}
.dsh-a2ui *{box-sizing:border-box;min-width:0;max-width:100%}.dsh-a2ui [hidden]{display:none!important}.dsh-a2ui :focus-visible{outline:2px solid var(--a2-accent);outline-offset:3px}
.dsh-a2ui :is(h1,h2,h3,h4,h5,h6){margin:0;line-height:1.25;color:inherit;font-weight:650;font-size:1.18em}.dsh-a2ui h1{font-size:1.42em}.dsh-a2ui h2{font-size:1.28em}
.a2-surface{display:grid;gap:12px}.a2-surface.is-frameless,.a2-card{padding:clamp(12px,3cqw,20px)}.a2-card{border:1px solid var(--a2-edge);border-radius:var(--a2-radius);background:var(--a2-base)}
.a2-row,.a2-column,.a2-list{display:flex;gap:12px;min-width:0}.a2-row{flex-wrap:wrap}.a2-row>*{flex-basis:max-content}.a2-column,.a2-list{flex-direction:column}.a2-list{margin:0;padding:0;list-style:none}.a2-list.is-horizontal{flex-direction:row;flex-wrap:wrap}
.a2-text,.a2-caption,.a2-status,.a2-preview,.a2-option{overflow-wrap:anywhere;white-space:pre-wrap}.a2-caption,.a2-status{color:var(--a2-muted);font-size:.875em}
.a2-divider{border:0;border-top:1px solid var(--a2-edge);margin:2px 0;width:100%}.a2-divider.is-vertical{border:0;border-left:1px solid var(--a2-edge);height:auto;min-height:1em;align-self:stretch;width:1px}
.a2-field{display:grid;grid-template-columns:minmax(0,1fr);gap:6px;min-width:min(100%,12em);font-size:.94em}.a2-field-label{font-weight:550;overflow-wrap:anywhere}.a2-check,.a2-option{display:flex;align-items:center;gap:8px;cursor:pointer;width:fit-content}.a2-field-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px}.a2-reading{font-variant-numeric:tabular-nums;color:var(--a2-accent);font-weight:650}
.dsh-a2ui :is(input,textarea,button){font:inherit;color:inherit}.a2-input{background:var(--a2-input);border:1px solid var(--a2-edge);border-radius:9px;padding:8px 10px;width:100%;margin:0;min-height:2.4em}.a2-input::placeholder{color:var(--a2-muted)}.a2-input:is(textarea){resize:vertical;min-height:5em}.dsh-a2ui :is([type=checkbox],[type=radio],[type=range]){accent-color:var(--a2-accent);margin:0}.dsh-a2ui [type=range]{width:100%;cursor:pointer;min-height:22px}
.a2-button,.a2-tab{background:var(--a2-input);border:1px solid var(--a2-edge);border-radius:9px;min-height:2.35em;padding:6px 12px;width:fit-content;overflow-wrap:anywhere;cursor:pointer}.a2-button:hover,.a2-tab:hover{border-color:var(--a2-accent)}.a2-button:disabled{opacity:.55;cursor:default}.a2-button.is-primary,.a2-tab[aria-selected=true]{background:var(--a2-accent);border-color:var(--a2-accent);color:var(--a2-primary)}.a2-button.is-borderless{background:transparent;border-color:transparent;color:var(--a2-accent)}
.a2-picker{display:grid;gap:9px;border:0;margin:0;padding:0}.a2-picker legend{padding:0 0 6px;overflow-wrap:anywhere}.a2-options{display:flex;flex-direction:column;gap:7px}.a2-options.is-chips{flex-direction:row;flex-wrap:wrap}.a2-options.is-chips .a2-option{border:1px solid var(--a2-edge);background:var(--a2-input);border-radius:99px;padding:5px 10px}.a2-options.is-chips .a2-option:has(input:checked){border-color:var(--a2-accent);color:var(--a2-accent)}
.a2-tabs{display:grid;gap:12px}.a2-tab-list,.a2-actions{display:flex;gap:6px;flex-wrap:wrap}.a2-confirm{display:grid;gap:8px;padding:12px;border:1px solid var(--a2-edge);border-radius:10px;background:var(--a2-base)}.a2-preview{font:inherit;margin:0;max-height:12em;overflow:auto}.a2-status:empty{display:none}
`

export function mountA2UI(root, value, ctx = {}) {
  const surfaces = buildSurfaces(value, { validate: !ctx.prevalidated })
  restore(surfaces, ctx.state)
  const doc = root.ownerDocument
  const lifetime = new AbortController()
  const prefix = `dsh-a2ui-${++nextMount}`
  let nextId = 0
  let saving = false
  const cleanups = []
  const element = (tag, className = '', content = '') => {
    const node = doc.createElement(tag)
    if (className) node.className = className
    if (content) node.textContent = content
    return node
  }
  const listen = (node, type, callback) => node.addEventListener(type, callback, { signal: lifetime.signal })
  const style = element('style', '', css)
  const container = element('div', `dsh-a2ui${ctx.dark ? ' is-dark' : ''}`)
  function snapshot(activeSurface, committedEdits) {
    const edits = []
    const widgets = []
    for (const surface of surfaces.values()) {
      const savedFields = surface === activeSurface ? committedEdits : surface.committedEdits
      for (const [componentId, value] of savedFields) edits.push({ surfaceId: surface.id, componentId, value })
      for (const [componentId, state] of surface.widgets) widgets.push({ surfaceId: surface.id, componentId, state })
    }
    return { a2ui: 1, edits, ...(widgets.length && { widgets }) }
  }

  function stateWithinLimits(state) {
    return state.edits.length <= MAX_EDITS && (state.widgets?.length ?? 0) <= MAX_EDITS && JSON.stringify(state).length <= 32000
  }

  function saveWidget(surface, componentId, next) {
    if (lifetime.signal.aborted || saving) return false
    const previous = surface.widgets.get(componentId)
    const finish = result => {
      saving = false
      if (result !== false) return true
      if (previous) surface.widgets.set(componentId, previous)
      else surface.widgets.delete(componentId)
      return false
    }
    surface.widgets.set(componentId, next)
    saving = true
    try {
      const state = snapshot()
      if (!stateWithinLimits(state)) return finish(false)
      const result = ctx.save(state)
      return typeof result?.then === 'function' ? Promise.resolve(result).then(finish, () => finish(false)) : finish(result)
    } catch {
      return finish(false)
    }
  }

  function cleanup() {
    lifetime.abort()
    cleanups.forEach(dispose => dispose())
    style.remove()
    container.remove()
  }

  function renderSurface(surface) {
    const rootType = surface.definitions.get('root').component
    const panel = element('div', `a2-surface${rootType === 'Card' ? '' : ' is-frameless'}`)
    const status = element('div', 'a2-status')
    status.setAttribute('role', 'status')
    const preview = element('div', 'a2-confirm')
    preview.hidden = true
    const previewLabel = element('div', 'a2-field-label', 'Черновик для чата')
    const previewText = element('pre', 'a2-preview')
    const previewActions = element('div', 'a2-actions')
    const confirm = element('button', 'a2-button is-primary', 'Перенести в чат')
    const cancel = element('button', 'a2-button', 'Отмена')
    confirm.type = cancel.type = 'button'
    previewActions.append(confirm, cancel)
    preview.append(previewLabel, previewText, previewActions)
    let pending = null
    let trigger = null
    const invalidFields = new Set()
    const read = value => resolve(surface, value)
    const label = value => text(read(value))
    const current = component => binding(component.value) ? read(component.value) : surface.edits.get(component.id) ?? component.value
    const refresh = source => surface.changes.forEach(update => update(source))
    const boundText = (node, value, fallback = '') => {
      surface.changes.push(() => { node.textContent = label(value) || fallback })
      return node
    }

    function closePreview(focus = false) {
      pending = null
      preview.hidden = true
      if (focus) trigger?.focus()
      trigger = null
    }

    listen(cancel, 'click', () => closePreview(true))
    listen(confirm, 'click', async () => {
      if (!pending) return
      const draft = pending
      closePreview(true)
      try {
        if (await ctx.reply(draft) === false) throw new Error('Rejected draft')
        if (!lifetime.signal.aborted) status.textContent = 'Черновик перенесён в поле чата.'
      } catch {
        if (!lifetime.signal.aborted) status.textContent = 'Не удалось перенести черновик.'
      }
    })

    async function runAction(event, button) {
      closePreview()
      if (event.name !== 'save' && event.name !== 'reply') {
        status.textContent = 'Это действие не поддерживается.'
        return
      }
      if (event.name === 'reply' && typeof ctx.reply !== 'function') {
        status.textContent = 'Перенос черновика в чат недоступен.'
        return
      }
      if (invalidFields.size) {
        status.textContent = 'Проверьте значение в числовом поле.'
        invalidFields.values().next().value.focus()
        return
      }
      if (event.name === 'save') {
        if (typeof ctx.save !== 'function') return
        if (saving) return
        const edits = new Map(surface.edits)
        const state = snapshot(surface, edits)
        if (!stateWithinLimits(state)) {
          status.textContent = 'Слишком много данных для сохранения.'
          return
        }
        saving = button.disabled = true
        status.textContent = 'Сохраняем изменения…'
        try {
          const accepted = await ctx.save(state)
          if (accepted === false) throw new Error('Rejected save')
          surface.committedEdits = edits
          if (!lifetime.signal.aborted) status.textContent = 'Изменения сохранены.'
        } catch {
          if (!lifetime.signal.aborted) status.textContent = 'Не удалось сохранить изменения.'
        } finally {
          saving = button.disabled = false
        }
        return
      }
      const message = label(event.userMessage).trim()
      if (!message) {
        status.textContent = 'Для черновика нужен текст сообщения.'
        return
      }
      const context = Object.fromEntries(Object.entries(event.context ?? {}).map(([key, value]) => [key, read(value)]).filter(([, value]) => value !== undefined))
      try {
        checkJson(context, { nodes: MAX_DRAFT, chars: MAX_DRAFT - message.length })
        const contextText = Object.keys(context).length ? JSON.stringify(context, null, 2) : ''
        pending = [message, contextText].filter(Boolean).join('\n\n')
        requireA2UI(pending.length <= MAX_DRAFT, 'черновик слишком большой')
      } catch {
        closePreview()
        status.textContent = 'Слишком много данных для черновика.'
        return
      }
      trigger = button
      previewText.textContent = pending
      status.textContent = ''
      preview.hidden = false
      confirm.focus()
    }

    function edit(component, value, source) {
      closePreview()
      try {
        if (!writeValue(surface, component, value)) {
          refresh()
          status.textContent = 'Недопустимое значение поля.'
          return
        }
      } catch {
        refresh()
        status.textContent = 'Не удалось обновить значение.'
        return
      }
      status.textContent = ''
      refresh(source)
    }

    function semantics(node, component) {
      const fields = component['@accessibility']
      if (!fields) return node
      surface.changes.push(() => {
        for (const [field, attribute] of [['label', 'aria-label'], ['description', 'aria-description']]) {
          if (fields[field] === undefined) continue
          const value = label(fields[field])
          if (value) node.setAttribute(attribute, value)
          else node.removeAttribute(attribute)
        }
        if (fields.live) node.setAttribute('aria-live', fields.live)
        if (fields.hidden !== undefined) node.setAttribute('aria-hidden', String(boolean(read(fields.hidden))))
      })
      return node
    }

    function layout(component) {
      const type = component.component.toLowerCase()
      const horizontal = type === 'list' && component.direction === 'horizontal'
      const node = element(type === 'list' ? 'ul' : 'div', `a2-${type}${horizontal ? ' is-horizontal' : ''}`)
      node.style.alignItems = alignment[component.align ?? 'stretch']
      if (component.justify) node.style.justifyContent = justification[component.justify]
      for (const key of component.children) {
        const child = render(key)
        const weight = surface.definitions.get(key).weight
        if (weight !== undefined) child.style.flexGrow = String(weight)
        else if (component.justify === 'stretch') child.style.flexGrow = '1'
        if (type === 'list') {
          const item = element('li')
          item.append(child)
          node.append(item)
        } else node.append(child)
      }
      return node
    }

    function renderText(component, inline) {
      const node = element(inline ? 'span' : 'div', component.variant === 'caption' ? 'a2-caption' : 'a2-text')
      let previous
      surface.changes.push(() => {
        const message = label(component.text)
        if (message === previous) return
        previous = message
        const heading = inline ? null : /^(#{1,6})[ \t]+([^\n]+)$/.exec(message)
        if (heading) node.replaceChildren(element(`h${heading[1].length}`, '', heading[2]))
        else node.textContent = message
      })
      return node
    }

    function renderField(component) {
      const wrapper = element('label', component.component === 'CheckBox' ? 'a2-check' : 'a2-field')
      const numeric = component.component === 'Slider'
      const checked = component.component === 'CheckBox'
      const control = element(component.variant === 'longText' ? 'textarea' : 'input', numeric || checked ? '' : 'a2-input')
      const defaultLabel = numeric ? 'Значение' : checked ? 'Выбор' : 'Текстовое поле'
      const caption = boundText(element('span', 'a2-field-label'), component.label, defaultLabel)
      if (numeric) {
        const field = surface.fields.get(component.id)
        const head = element('span', 'a2-field-head')
        const reading = element('span', 'a2-reading')
        reading.setAttribute('aria-hidden', 'true')
        head.append(caption, reading)
        wrapper.append(head, control)
        control.type = 'range'
        control.min = String(component.steps ? 0 : component.min ?? 0)
        control.max = String(component.steps ?? component.max)
        control.step = component.steps ? '1' : 'any'
        surface.changes.push(() => {
          const value = current(component)
          const position = String(field.toControl(value))
          if (control.value !== position) control.value = position
          const formatted = displayNumber(value)
          reading.textContent = formatted
          control.setAttribute('aria-valuetext', formatted)
        })
        listen(control, 'input', () => edit(component, field.fromControl(Number(control.value)), control))
      } else if (checked) {
        control.type = 'checkbox'
        wrapper.append(control, caption)
        surface.changes.push(() => { control.checked = current(component) })
        listen(control, 'change', () => edit(component, control.checked, control))
      } else {
        const number = component.variant === 'number'
        if (component.variant !== 'longText') control.type = number ? 'number' : 'text'
        if (number) control.step = 'any'
        control.maxLength = MAX_INPUT
        control.autocomplete = 'off'
        wrapper.append(caption, control)
        surface.changes.push(source => {
          const display = current(component)
          if (source !== control && !invalidFields.has(control) && control.value !== display) control.value = display
          control.placeholder = label(component.placeholder)
        })
        listen(control, 'input', () => {
          if (control.validity?.badInput) {
            invalidFields.add(control)
            control.setAttribute('aria-invalid', 'true')
            closePreview()
            return
          }
          invalidFields.delete(control)
          control.removeAttribute('aria-invalid')
          edit(component, control.value, control)
        })
      }
      semantics(control, component)
      return wrapper
    }

    function renderChoices(component) {
      const wrapper = element('fieldset', 'a2-picker')
      const legend = boundText(element('legend', 'a2-field-label'), component.label, 'Варианты')
      const choices = element('div', `a2-options${component.displayStyle === 'chips' ? ' is-chips' : ''}`)
      const filter = element('input', 'a2-input')
      filter.type = 'search'
      filter.setAttribute('aria-label', 'Фильтр вариантов')
      filter.placeholder = 'Найти вариант'
      filter.maxLength = MAX_INPUT
      filter.autocomplete = 'off'
      const group = `${prefix}-${++nextId}`
      const multiple = component.variant === 'multipleSelection'
      const selectedValues = () => current(component)
      const optionRows = []
      for (const option of component.options) {
        const row = element('label', 'a2-option')
        const caption = element('span')
        const control = element('input')
        control.type = multiple ? 'checkbox' : 'radio'
        control.name = group
        row.append(control, caption)
        choices.append(row)
        optionRows.push({ row, caption })
        surface.changes.push(() => {
          control.checked = selectedValues().includes(option.value)
          caption.textContent = label(option.label) || option.value
        })
        listen(control, 'change', () => {
          const previous = selectedValues().filter(key => key !== option.value)
          edit(component, multiple ? [...previous, ...(control.checked ? [option.value] : [])] : [option.value], control)
        })
      }
      wrapper.append(legend)
      if (component.filterable) {
        const updateFilter = () => {
          const query = filter.value.slice(0, MAX_INPUT).toLocaleLowerCase()
          for (const { row, caption } of optionRows) row.hidden = !caption.textContent.toLocaleLowerCase().includes(query)
        }
        listen(filter, 'input', updateFilter)
        surface.changes.push(updateFilter)
        wrapper.append(filter)
      }
      wrapper.append(choices)
      return wrapper
    }

    function renderTabs(component) {
      const wrapper = element('div', 'a2-tabs')
      const tabs = element('div', 'a2-tab-list')
      tabs.setAttribute('role', 'tablist')
      tabs.setAttribute('aria-label', 'Разделы')
      wrapper.append(tabs)
      const entries = component.tabs.map(tab => {
        const button = boundText(element('button', 'a2-tab'), tab.title, 'Раздел')
        const panel = element('div')
        const name = `${prefix}-${++nextId}`
        button.type = 'button'
        button.id = `${name}-tab`
        button.setAttribute('role', 'tab')
        button.setAttribute('aria-controls', `${name}-panel`)
        panel.id = `${name}-panel`
        panel.tabIndex = 0
        panel.setAttribute('role', 'tabpanel')
        panel.setAttribute('aria-labelledby', button.id)
        panel.append(render(tab.child))
        tabs.append(button)
        wrapper.append(panel)
        return { button, panel }
      })
      function activate(index, focus) {
        for (const [position, { button, panel }] of entries.entries()) {
          const active = position === index
          button.setAttribute('aria-selected', String(active))
          button.tabIndex = active ? 0 : -1
          panel.hidden = !active
        }
        if (focus) entries[index].button.focus()
      }
      entries.forEach(({ button }, index) => {
        listen(button, 'click', () => activate(index, false))
        listen(button, 'keydown', event => {
          const positions = { ArrowRight: (index + 1) % entries.length, ArrowLeft: (index + entries.length - 1) % entries.length, Home: 0, End: entries.length - 1 }
          if (!Object.hasOwn(positions, event.key)) return
          event.preventDefault()
          activate(positions[event.key], true)
        })
      })
      activate(0, false)
      return wrapper
    }

    function render(key, inline = false) {
      const component = surface.definitions.get(key)
      let node
      switch (component.component) {
        case 'Row': case 'Column': case 'List': node = layout(component); break
        case 'Text': node = renderText(component, inline); break
        case 'Divider': node = element('hr', `a2-divider${component.axis === 'vertical' ? ' is-vertical' : ''}`); break
        case 'Card':
          node = element('div', 'a2-card')
          node.append(render(component.child))
          break
        case 'Button': {
          const event = component.action.event
          node = element('button', `a2-button is-${component.variant ?? 'default'}`)
          node.type = 'button'
          if (event.name === 'save') {
            node.textContent = 'Сохранить поля'
            node.disabled = typeof ctx.save !== 'function'
            listen(node, 'click', () => runAction(event, node))
            return node
          }
          node.append(render(component.child, true))
          listen(node, 'click', () => runAction(event, node))
          break
        }
        case 'TextField': case 'Slider': case 'CheckBox': return renderField(component)
        case 'ChoicePicker': node = renderChoices(component); break
        case 'Tabs': node = renderTabs(component); break
        default: {
          node = element('div', 'a2-widget')
          const custom = customComponents.get(component.component)
          cleanups.push(custom.mount(node, surface.customValues.get(key), {
            dark: ctx.dark,
            state: surface.widgets.get(key),
            save: typeof ctx.save === 'function' ? next => saveWidget(surface, key, next) : undefined,
            reply: typeof ctx.reply === 'function' ? draft => !lifetime.signal.aborted && ctx.reply(draft) : undefined,
          }))
        }
      }
      return semantics(node, component)
    }

    panel.append(render('root'), preview, status)
    refresh()
    return panel
  }

  try {
    for (const surface of surfaces.values()) container.append(renderSurface(surface))
    if (surfaces.size) root.append(style, container)
    return cleanup
  } catch (error) {
    cleanup()
    throw error
  }
}
