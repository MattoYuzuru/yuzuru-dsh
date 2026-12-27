// Deterministic fixtures. No account, website or model is contacted.
import assert from 'node:assert/strict';
import { researchMetadata, researchSources } from '../../core/execution/web-references.js';

export async function seedWebEvidence(runtime, english) {
  const botId = 'bot_prime';
  const page = 'https://www.iana.org/domains/reserved';
  const rfc = 'https://www.rfc-editor.org/rfc/rfc9110.html';
  const missed = 'https://example.org/programme';
  const source = researchSources();
  const response = {};
  source.add('web_search', { isError: false, meta: { sources: [{ url: page }, { url: rfc }], truncated: true } });
  source.add('web_fetch', { isError: false, meta: { url: page, statusCode: 200, truncated: false } });
  source.retain(response);
  const tr = (en, ru) => english ? en : ru;
  const append = (role, text, count) => runtime.repository.appendChatMessage({
    botId, role, text, createdAt: new Date(Date.now() - count * 30_000).toISOString(),
    ...(role === 'assistant' && { metadata: { beat: 'single', tainted: true, ...researchMetadata(text, [response]) } }),
  });
  await append('user', tr('Did you find a concert programme?', 'Нашёл программу концерта?'), 4);
  await append('assistant', tr('I could not confirm the event schedule at ', 'Подтвердить расписание на ') +
    '[example.org](' + missed + ')' + tr('.', ' не удалось.'), 3);
  await append('user', tr('Which RFCs does IANA cite for example domains? What is RFC 9110 called?',
    'На какие RFC ссылается IANA для доменов-примеров? Как называется RFC 9110?'), 2);
  await append('assistant', '[IANA](' + page + ') ' + tr('cites **RFC 2606** and **RFC 6761**.',
    'ссылается на **RFC 2606** и **RFC 6761**.') + '\n\n[RFC 9110](' + rfc + ') — HTTP Semantics.', 1);
  const trace = runtime.features.performance.begin('worker');
  trace.source('web_search', 1320, true);
  trace.source('web_fetch', 220, true);
  trace.end({ ok: true, usageIncomplete: true, usage: { inputTokens: 1024, outputTokens: 48, cacheReadTokens: 512, totalTokens: 1072 } });
}

export async function exerciseWebEvidence({ stats, mount, until, countProviderCalls, requests }) {
  const before = countProviderCalls();
  const writes = () => requests.filter(q => q.method !== 'GET').length;
  for (const language of ['ru', 'en']) {
    const page = mount('?lang=' + language);
    try {
      const blocks = await until(() => {
        const rows = [...page.d.querySelectorAll('details.dots-web-sources')];
        return rows.length === 2 ? rows : null;
      }, 'web receipts');
      const [warning, reply] = blocks;
      const n = writes();
      assert.match(warning.textContent, language === 'ru' ? /Без подтверждения/ : /without a matching source/);
      assert.equal(warning.querySelectorAll('a').length, 0);
      assert.equal(reply.open, false);
      reply.querySelector('summary').click();
      assert.equal(reply.open, true);
      assert.match(reply.textContent, language === 'ru' ? /Страница открыта/ : /Page opened/);
      assert.match(reply.textContent, language === 'ru' ? /Только выдача поиска/ : /Search result only/);
      const links = [...reply.querySelectorAll('a')];
      assert.deepEqual(links.map(a => a.hostname), ['www.iana.org', 'www.rfc-editor.org']);
      assert(links.every(a => a.rel.includes('noopener') && a.rel.includes('noreferrer')));
      assert.equal(writes(), n);
      reply.querySelector('summary').click();
      assert.equal(reply.open, false);
    } finally { page.close(); }
  }
  assert.equal(countProviderCalls(), before);
  stats.webReceipts = { languages: 2, rows: 4, extraCalls: 0 };
}
