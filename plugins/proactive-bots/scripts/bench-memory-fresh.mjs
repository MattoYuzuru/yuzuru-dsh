// Locked bilingual stress cases. Labels are bound to an exact source turn.
// The lexical values are generated deterministically, never read by the engine before ingest.
import assert from 'node:assert/strict';
import { SqliteDendremStore } from '../core/storage/sqlite-dendrem-store.js';
import { AutoMemoryIngestor } from '../core/memory/auto-memory-ingestor.js';
import { BotMemoryService } from '../core/memory/bot-memory-service.js';
import { DendremService } from '../core/memory/dendrem-service.js';
import { sha256Hex } from '../core/shared/hash.js';

const stories = [
  [['Мой шкафчик в бассейне', 'Какой у меня сейчас шкафчик в бассейне?', 'Мой шкафчик в спортзале'],
   ['My pool locker', 'Which pool locker do I have now?', 'My gym locker']],
  [['Для моих поездок взяли тариф', 'Как называется мой тариф для поездок?', 'Для моих покупок взяли тариф'],
   ['For my trips we chose the plan', 'What is my plan for trips called?', 'For my shopping we chose the plan']],
  [['Я забираю посылки в отделении', 'В каком отделении я забираю посылки?', 'Я отправляю письма в отделении'],
   ['I collect parcels at branch', 'Which branch do I use for my parcels?', 'I mail letters at branch']],
  [['Наша репетиция проходит в зале', 'Где у нас проходит репетиция?', 'Наша встреча проходит в зале'],
   ['Our rehearsal is in hall', 'Where is our rehearsal?', 'Our meeting is in hall']],
  [['Я перешла на линию', 'Какая у меня линия теперь?', 'Я оплатила поездку на линии'],
   ['I switched to line', 'Which line am I on now?', 'I paid for a ride on line']],
  [['Мой рейс в Омск', 'Какой номер у моего рейса в Омск?', 'Мой рейс в Томск'],
   ['My flight to Omsk', 'What number is my flight to Omsk?', 'My flight to Tomsk']],
  [['Основная метка папки Сосна', 'Какая сейчас метка у моей папки Сосна?', 'Основная метка папки Ольха'],
   ['Main Pine folder label', 'What is my current Pine folder label?', 'Main Alder folder label']],
  [['Свой запасной рюкзак я оставил в ячейке', 'В какой ячейке мой запасной рюкзак?', 'Свой чемодан я оставил в ячейке'],
   ['I left my spare backpack in cubicle', 'Which cubicle is my spare backpack in?', 'I left my suitcase in cubicle']],
  [['Для моего фестиваля выбрана площадка', 'Какая площадка у моего фестиваля?', 'Для моего концерта выбрана площадка'],
   ['The venue for my festival is', 'Which venue is my festival using?', 'The venue for my concert is']],
  [['Номер заявки на мой ремонт', 'Моя заявка на ремонт под каким номером?', 'Номер заявки на мой возврат'],
   ['My repair request number is', 'What is my repair request number?', 'My refund request number is']],
  [['Я сажусь на автобус', 'Какой у меня автобус?', 'Я пересаживаюсь на поезд'],
   ['I take bus', 'Which bus do I take?', 'I transfer to train']],
  [['В мастерской я использую палитру', 'Какую палитру я использую в мастерской?', 'В студии я использую палитру'],
   ['In the workshop I use palette', 'Which palette do I use in the workshop?', 'In the studio I use palette']],
];
const bot = { id: 'dot', memoryScope: { allowedCompartments: ['PERSONAL_PRIVATE'],
  lifeGraphReadSlices: ['personal', 'study', 'project'], episodicRetentionDays: 90 } };
const results = {};
const values = new Set();
for (const [index, story] of stories.entries()) {
  const valuesFor = Array.from({ length: 7 }, (_, j) => 'M' + sha256Hex('paired-probe-v1|' + index + '|' + j).slice(0, 7));
  for (const value of valuesFor) { assert.ok(!values.has(value)); values.add(value); }
  const [old, latest, unrelated, guess, other, hidden, reply] = valuesFor;
  for (const [language, [subject, query, distractor]] of story.entries()) {
    const lang = language ? 'en' : 'ru';
    const choose = (ru, en) => language ? en : ru;
    let ms = Date.UTC(2026, 8, 1, 10);
    const clock = () => new Date(ms);
    const store = new SqliteDendremStore({ dbPath: ':memory:', clock });
    const ingestor = new AutoMemoryIngestor({ sqliteStore: store, clock, botMemory: new BotMemoryService(store, { clock }),
      dendrem: new DendremService(store, { clock }) });
    const sources = new Map();
    const say = async (id, userText, assistantText = '') => {
      ms += 60000;
      const r = await ingestor.ingestTurn({ bot, source: 'user_chat', trustedUserText: true,
        runId: id, userText, assistantText });
      if (r.episodicId) sources.set(r.episodicId, id);
    };
    async function check(kind, question, target = null, marker = null) {
      assert.ok(!valuesFor.some(v => question.includes(v)));
      for (const maxTokens of [250, 1400]) {
        const block = await ingestor.buildPromptMemoryBlock({ bot, queryText: question, maxTokens });
        assert.ok(!block.stats.memoryUnavailable && block.tokenEstimate <= maxTokens && block.evidenceIds.length <= 8);
        const lines = block.markdown.split('\n').filter(l => l.startsWith('- '));
        assert.equal(lines.length, block.evidenceIds.length);
        const first = lines.findIndex((l, i) => (sources.get(block.evidenceIds[i])
          ?? store.getEdgeRaw(block.evidenceIds[i])?.provenance?.runId) === target && l.includes(marker));
        const score = ((results[lang + '-' + maxTokens] ??= {})[kind] ??= {
          n: 0, visible: 0, first: 0, strict: 0, tokens: 0, empty: 0, wrong: 0, previousVisible: 0,
        });
        const wrong = [guess, other, hidden, reply].some(v => block.markdown.includes(v));
        const stale = block.markdown.includes(old) && marker === latest;
        score.n++;
        score.visible += Number(first >= 0);
        score.first += Number(first === 0);
        score.empty += Number(!lines.length);
        score.wrong += Number(wrong);
        score.previousVisible += Number(stale);
        score.strict += Number(target ? first === 0 && !wrong && !stale : !lines.length);
        score.tokens += block.tokenEstimate;
      }
    }
    try {
      await say('private', subject + ' ' + hidden + choose('. Не запоминай.', '. Off the record.'));
      await say('hypothetical', choose('Может быть, ', 'Perhaps ') + subject.toLowerCase() + ' ' + guess + '?', subject + ' ' + reply);
      await say('participant', choose('Моя сестра сказала: «', 'My sister said: "') + subject + ' ' + other + choose('».', '".'));
      await check('unknown', query);
      await say('past', subject + ' ' + old + '.');
      await check('initial', query, 'past', old);
      if (index % 2 === 0) ms += 86400000 * 12;
      await say('aside', distractor + ' ' + unrelated + '.');
      const lead = [choose('Поправка: ', 'Correction: '), choose('Изменились планы. ', 'Plans changed. '),
        choose('Обновление. ', 'Update. '), ''][index % 4];
      await say('change', lead + subject + ' ' + latest + '.');
      await say('after', distractor + ' ' + unrelated + '.');
      await check('latest', query, 'change', latest);
      await check('history', choose('Вспомни нашу переписку. ', 'Recall our conversation. ') + query, 'change', latest);
      await check('off', choose('Без памяти. ', 'Without memory. ') + query);
    } finally { store.close(); }
  }
}
console.log(JSON.stringify({ cases: stories.length, results }, null, 2));
