import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = file => readFileSync(new URL('../client/src/' + file, import.meta.url), 'utf8');
const locale = lang => JSON.parse(read('../../locale/' + lang + '.json')).ui;
const en = locale('en');
const ru = locale('ru');

function catalogue(lang, extensions = true) {
  const tracks = ['Autonomy', 'Trust', 'Remote', 'Surfaces', 'Dive', 'Performance'];
  const source = [
    read('01b-localization.js'), read('02-helpers.js'),
    read('11-header-settings-mount.js').split('function DotsVoiceDisclosure')[0],
    read('05x-settings-search.js'),
    'const index = dotsSettingsIndex(DOTS_TRANSLATORS[lang]);',
    '({ index, find: query => dotsFindSettings(index, query) })',
  ].join('\n');
  return runInNewContext(source, {
    en, ru, lang,
    ...extensions && Object.fromEntries(tracks.map(track => ['Dots' + track + 'Settings', () => null])),
  });
}

test('settings find the same destination in either language, including nested groups', () => {
  for (const language of ['ru', 'en']) {
    const { index, find } = catalogue(language);
    assert.equal(new Set(index.map(item => item.section)).size, 12);
    assert.equal(new Set(index.map(item => item.section + item.anchor)).size, index.length);
    for (const { title, hint, anchor } of index) {
      assert.ok(title && hint, anchor);
      assert.doesNotMatch(title + hint, /undefined|settings\./);
      if (language === 'en') assert.doesNotMatch(title + hint, /[а-яё]/iu);
    }
    const cases = {
      'Сменить язык': 'language', русский: 'language', 'interface language': 'language',
      'Как увеличить шрифт': 'settings.fontSize', 'dark theme': 'settings.ambientTheme',
      'как выбрать модель': 'settings.defaultChatModel', 'стиль ответа': 'settings.defaultTone',
      'сравнить голоса': 'voice', 'compare voices': 'voice',
      'кратко': 'settings.defaultBrevity', 'Ответов тон': 'settings.defaultTone',
      'не беспокоить': 'config.quietHours', 'тихие часы': 'config.quietHours', 'quiet hours': 'config.quietHours',
      'уведомления ночью': 'config.quietHours', 'срочные': 'settings.allowUrgent',
      'ЧАСОВОЙ-пояс': 'settings.timezone', 'time zone': 'settings.timezone',
      'дневной лимит': 'settings.hardCapUsd', 'daily limit': 'settings.hardCapUsd',
      'лимит на месяц': 'settings.monthlyCapUsd', 'monthly budget': 'settings.monthlyCapUsd',
      'подписка': 'config.billingPolicy', 'cashguard': 'settings.billingSection',
      'reasoning effort': 'effort', 'голос': 'voice', микроф: 'microphone', 'tts': 'settings.defaultTts',
      'каталог моделей': 'settings.modelCatalog', 'mcp router': 'settings.mcpRouterConfigPath',
      'LMS / SSO': 'settings.lmsSsoHosts', 'сайт пароль': 'auth.vaultTitle',
      'темная тема': 'settings.ambientTheme', 'тёмная тема': 'settings.ambientTheme',
    };
    for (const [query, anchor] of Object.entries(cases)) assert.equal(find(query)[0]?.anchor, anchor, query);
    const dict = language === 'ru' ? ru : en;
    assert.equal(find('monthly budget')[0].hint, dict['settings.modelsSection'] + ' › ' + dict['settings.billingSection']);
    assert.deepEqual(Array.from(find('connections'), row => row.section), ['integrations']);
    for (const query of ['...', '  ', 'missing setting', 'mic budget', '.*(test)']) assert.equal(find(query).length, 0);
  }
});

test('extension aliases point to installed pages only', () => {
  const full = catalogue('en');
  const limited = catalogue('ru', false);
  for (const [query, section] of Object.entries({
    'права на папки': 'trust', 'api keys': 'trust', 'как подключить телеграм': 'remote', 'botfather': 'remote',
    'скорость ответов': 'performance', 'напоминания': 'autonomy', 'dreams': 'autonomy',
    'черновик обещания': 'autonomy', 'promises': 'autonomy', 'исправить шаги': 'dive',
    'запись экрана': 'dive', 'практика': 'dive', 'опрос': 'surfaces', '/compare': 'surfaces',
  })) {
    assert.equal(full.find(query)[0]?.section, section, query);
    assert.ok(!limited.find(query).some(item => item.section === section));
  }
  assert.equal(new Set(limited.index.map(item => item.section)).size, 6);
});
