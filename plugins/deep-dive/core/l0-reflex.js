const COLOR_MAP = {
  red: '#EF4444', красный: '#EF4444', красным: '#EF4444',
  blue: '#38BDF8', синий: '#38BDF8', синим: '#38BDF8', голубой: '#38BDF8', голубым: '#38BDF8',
  green: '#10B981', зелёный: '#10B981', зеленый: '#10B981', зелёным: '#10B981', зеленым: '#10B981',
  yellow: '#F59E0B', жёлтый: '#F59E0B', желтый: '#F59E0B', оранжевый: '#F59E0B',
  purple: '#A855F7', фиолетовый: '#A855F7', фиолетовым: '#A855F7',
  pink: '#EC4899', розовый: '#EC4899', розовым: '#EC4899',
  cyan: '#06B6D4', бирюзовый: '#06B6D4',
  white: '#F8FAFC', белый: '#F8FAFC', белым: '#F8FAFC',
};

/**
 * L0 Fast Reflex Engine (< 50 ms deterministic local commands — zero LLM tokens).
 */
export function matchL0Reflex(rawText, { axNodes = [] } = {}) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const lower = text.toLowerCase().replace(/ё/gu, 'е');

  // 1. Instant Stop
  if (/^(stop|pause|halt|cancel|стоп|стой|хватит|отмена|пауза)[!.\s]*$/u.test(lower)) {
    return { kind: 'stop', speak: 'Остановлено.' };
  }

  // 2. Clear drawings
  if (/^(clear|clear screen|clear overlay|очисти|очисти экран|убери рисунки|сотри все)[!.\s]*$/u.test(lower)) {
    return { kind: 'clear_overlay', speak: 'Экран очищен.' };
  }

  // 3. Capsule compact / normal mode
  if (/^(compact|compact mode|minimize|компактный|компактный режим|сверни панель|уменьши)[!.\s]*$/u.test(lower)) {
    return { kind: 'capsule_mode', mode: 'compact', speak: 'Компактный режим.' };
  }
  if (/^(normal|normal mode|expand|обычный|обычный режим|разверни панель)[!.\s]*$/u.test(lower)) {
    return { kind: 'capsule_mode', mode: 'normal', speak: 'Обычный режим.' };
  }

  // 4. Overlay color change
  const colorMatch = /(?:цвет|color|покрась|сделай(?:\s+цвет)?)\s+(#?[a-zа-я0-9]+)/iu.exec(lower);
  if (colorMatch) {
    const token = colorMatch[1].toLowerCase();
    const hex = /^#[0-9a-f]{6}$/i.test(token) ? token.toUpperCase() : COLOR_MAP[token];
    if (hex) {
      return { kind: 'set_color', color: hex, speak: `Цвет изменён.` };
    }
  }

  // 5. Toggle SoM numbered badges
  if (/^(show numbers|som|покажи номера|номера элементов|пронумеруй)[!.\s]*$/u.test(lower)) {
    return { kind: 'som_toggle', visible: true, speak: 'Показал номера элементов.' };
  }
  if (/^(hide numbers|убери номера|скрой номера)[!.\s]*$/u.test(lower)) {
    return { kind: 'som_toggle', visible: false, speak: 'Скрыл номера.' };
  }

  // 6. Direct SoM numbered click ("click 12" / "нажми 5")
  const somClick = /^(?:click|press|tap|нажми|кликни|жми)\s+#?(\d{1,3})[!.\s]*$/u.exec(lower);
  if (somClick) {
    const somId = Number(somClick[1]);
    const node = axNodes.find(n => n.id === somId);
    return { kind: 'som_click', somId, node: node || null, speak: `Нажимаю элемент ${somId}.` };
  }

  // 7. Fast scroll
  if (/^(scroll down|скролл вниз|прокрути вниз|листай вниз)[!.\s]*$/u.test(lower)) {
    return { kind: 'scroll', dx: 0, dy: -360, speak: 'Прокрутил вниз.' };
  }
  if (/^(scroll up|скролл вверх|прокрути вверх|листай вверх)[!.\s]*$/u.test(lower)) {
    return { kind: 'scroll', dx: 0, dy: 360, speak: 'Прокрутил вверх.' };
  }

  // 8. Fast app launch / focus ("открой Safari" / "open Chrome")
  const openApp = /^(?:open|launch|focus|switch to|открой|запусти|переключись на)\s+([a-zа-я0-9 ._-]{2,40})[!.\s]*$/iu.exec(text);
  if (openApp) {
    const app = openApp[1].trim();
    if (!/\s+(и|and|then|чтобы|to)\s+/iu.test(app)) {
      return { kind: 'launch_app', app, speak: `Открываю ${app}.` };
    }
  }

  return null;
}
