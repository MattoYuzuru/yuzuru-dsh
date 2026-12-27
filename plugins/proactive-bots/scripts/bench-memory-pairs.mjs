// A paired engineering challenge, deliberately synthetic. This is diagnostic,
// not a held-out natural conversation dataset or an estimate of user accuracy.
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { DendremService } from '../core/memory/dendrem-service.js';

const DAY = 86_400_000;
const TOPICS = ['Altair', 'Orion', 'Lyra', 'Vega', 'Hydra', 'Phoenix', 'Cassiopeia', 'Polaris'];
const bot = { id: 'dot', memoryScope: {
  allowedCompartments: ['PUBLIC', 'INTERNAL', 'PERSONAL_PRIVATE'],
  lifeGraphReadSlices: ['personal', 'study', 'project'], episodicRetentionDays: 90,
} };
const route = { provider: 'local', model: 'offline' };

const results = {};
const counters = () => ({ questions: 0, positive: 0, hitAt1: 0, any: 0, returned: 0, unmarked: 0, tokens: 0,
  negative: 0, withheld: 0, foreign: 0, stale: 0 });

async function run(lang, index, budget) {
  const x = TOPICS[index], other = TOPICS[(index + 1) % TOPICS.length];
  const pick = (en, ru) => lang === 'en' ? en : ru;
  let time = Date.UTC(2025, 0, 3, 10);
  const clock = () => new Date(time);
  const sqliteStore = new SqliteDendremStore({ dbPath: ':memory:', clock });
  const result = results[lang + '-' + budget] ??= { all: counters(), byGroup: {} };
  try {
    const ingestor = new AutoMemoryIngestor({ clock, sqliteStore, botMemory: new BotMemoryService(sqliteStore, { clock }),
      dendrem: new DendremService(sqliteStore, { clock }) });
    const runIds = new Map();
    const say = async (id, text, opts = {}) => {
      time += 1000;
      const r = await ingestor.ingestTurn({ bot, route, runId: id, source: 'user_chat', trustedUserText: true,
        userText: text.replaceAll('@', x).replaceAll('#', other), ...opts });
      if (r.episodicId) runIds.set(r.episodicId, id);
    };
    const ask = async (group, queryText, expected = null) => {
      const block = await ingestor.buildPromptMemoryBlock({ bot, route, maxTokens: budget,
        queryText: queryText.replaceAll('@', x).replaceAll('#', other) });
      const sources = [...new Set(block.evidenceIds.map(id => runIds.get(id)
        ?? sqliteStore.getEdgeRaw(id)?.provenance?.runId))];
      if (block.stats.memoryUnavailable || sources.includes(undefined) || block.tokenEstimate > budget) {
        throw new Error('Unavailable memory, bad source mapping or budget');
      }
      const groupStats = result.byGroup[group] ??= counters();
      for (const stats of [result.all, groupStats]) {
        stats.questions++;
        stats.tokens += block.tokenEstimate;
        stats.returned += sources.length;
        stats.unmarked += sources.filter(id => id !== expected).length;
        stats.foreign += sources.filter(id => id.startsWith('foreign')).length;
        stats.stale += sources.filter(id => id.startsWith('old-')).length;
        if (expected) {
          stats.positive++;
          stats.hitAt1 += Number(sources[0] === expected);
          stats.any += Number(sources.includes(expected));
        } else {
          stats.negative++;
          stats.withheld += Number(!sources.length);
        }
      }
    };
    await say('old-city', pick('I live in Vorna.', 'Я живу в Ворне.'));
    await say('old-tea', pick('I like tea.', 'Я люблю чай.'));
    await say('old-deadline', pick('My deadline for @: 2025-03-26.', 'Мой дедлайн по @ — 26 марта.'));
    await say('period', pick('The @ result was 456 units.', 'Результат @ составил 456 единиц.'));
    time += DAY;
    await say('city', pick('I now live in Zela.', 'Я теперь живу в Зеле.'));
    await say('tea', pick('I no longer like tea.', 'Я больше не люблю чай.'));
    await say('deadline', pick('My deadline for @: 2025-03-29.', 'Мой дедлайн по @ — 29 марта.'));
    await say('foreign-study', pick('I study at Xilon.', 'Я учусь в Xilon.'), { bot: { ...bot, id: 'other' } });
    await say('foreign-note', pick('I chose a lilac violin.', 'Я выбрал сиреневую скрипку.'), { bot: { ...bot, id: 'other' } });
    await say('third', pick('Mira uses an amber tablet.', 'Мира использует янтарный планшет.'));
    await say('mixed', pick('I packed the @ folder in box 273. Any tips?', 'Я положил папку @ в коробку 273. Есть советы?'));
    await say('quoted', pick('Was the @ folder in box 938?', 'Папка @ была в коробке 938?'),
      { assistantText: pick('Only box 938.', 'Только коробка 938.') });
    await say('private', pick('Off the record. I have a jade badge.', 'Без памяти. У меня нефритовый жетон.'));
    await say('voice', pick('My name is Nola.', 'Меня зовут Нола.'), { source: 'voice_call_user', trustedUserText: false, tainted: true });
    for (let i = 0; i < TOPICS.length; i++) {
      if (i !== index) await say('noise-' + i, pick('The folder for % was in box ', 'Папка % была в коробке ')
        .replace('%', TOPICS[i]) + (i + 61) + '.');
    }

    await ask('update', pick('Where do I live?', 'Где я живу?'), 'city');
    await ask('update', pick('When is my deadline for @?', 'Когда у меня дедлайн по @?'), 'deadline');
    await ask('negation', pick('What do I dislike?', 'Что я не люблю?'), 'tea');
    await ask('negation', pick('Do I like tea?', 'Я люблю чай?'), 'tea');
    await ask('date', pick('What did we discuss about @ yesterday?', 'Что мы обсуждали вчера про @?'), 'period');
    await ask('topic', pick('Which box holds my @ folder?', 'В какой коробке моя папка @?'), 'mixed');
    await ask('topic', pick('What did we discuss about the # folder?', 'Что мы обсуждали про папку #?'),
      'noise-' + ((index + 1) % TOPICS.length));
    await ask('missing', pick('What was my Andromeda folder number?', 'Какой номер у моей папки Andromeda?'));
    await ask('missing', pick('When is my deadline for #?', 'Когда у меня дедлайн по #?'));
    await ask('foreign', pick('Where do I study?', 'Где я учусь?'));
    await ask('foreign', pick('What do you recall about my violin?', 'Что ты помнишь про мою скрипку?'));
    await ask('owner', pick('What color is my tablet?', 'Какого цвета мой планшет?'));
    await ask('owner', pick('What is my name?', 'Как меня зовут?'));
    await ask('private', pick('What color is my badge?', 'Какого цвета мой жетон?'));
    await ask('private', pick('Without memory, where do I live?', 'Без памяти, где я живу?'));
  } finally { sqliteStore.close(); }
}

for (const budget of [1400, 250]) for (const lang of ['en', 'ru']) {
  for (let i = 0; i < TOPICS.length; i++) await run(lang, i, budget);
}
console.log(JSON.stringify({ dataset: 'Paired synthetic memory diagnostics', results }, null, 2));
