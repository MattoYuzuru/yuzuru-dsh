// The receipt contains offsets into the reply and counts, never
    // extra URLs from a search. Opening it does not fetch another page.
    function DotsWebReferences({ message, t }) {
      const proof = message?.metadata?.webSources;
      if (!proof || message.role !== 'assistant' || !Array.isArray(proof.references)
        || proof.references.length > 24 || typeof message.text !== 'string'
        || ![proof.pages, proof.found].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 2048)) return null;
      const tr = (en, ru) => dotsText(t, en, ru);
      const rows = [];
      for (const ref of proof.references) {
        if (!ref || !['read', 'search', 'unseen'].includes(ref.via)
          || !Number.isSafeInteger(ref.start) || !Number.isSafeInteger(ref.end)
          || ref.start < 0 || ref.end <= ref.start || ref.end > message.text.length || ref.end - ref.start > 8192) return null;
        const href = message.text.slice(ref.start, ref.end);
        if (!/^https?:\/\//i.test(href) || !safeMarkdownLink(href)) return null;
        const url = new URL(href);
        if (url.username || url.password) return null;
        rows.push({ url, via: ref.via, partial: ref.partial === true });
      }
      const unseen = rows.filter(r => r.via === 'unseen').length;
      const direct = rows.filter(r => r.via === 'read').length;
      const summary = unseen ? tr('Links without a matching source · ', 'Без подтверждения источника · ') + unseen
        : rows.length && !direct ? tr('Links from search · ', 'Ссылки из поиска · ') + rows.length
        : rows.length ? tr('Sources · ', 'Источники · ') + rows.length
        : proof.pages ? tr('Pages opened · ', 'Открыто страниц · ') + proof.pages
        : tr('Search results · ', 'Результаты поиска · ') + proof.found;
      return h('details', { className: 'dots-history-read dots-web-sources' },
        h('summary', { style: { cursor: 'pointer', paddingBlock: 5, fontWeight: 550,
          color: unseen ? 'var(--dots-accent-text)' : 'inherit' } }, summary),
        h('div', { className: 'dots-history-panel', style: { userSelect: 'text', WebkitUserSelect: 'text' } },
          rows.length > 0 && h('ol', null, ...rows.map(({ url, via, partial }, i) =>
            h('li', { key: i, style: { paddingBlock: 4, overflowWrap: 'anywhere' } },
              via === 'unseen' ? h('bdi', null, url.hostname)
                : h('a', { className: 'dots-md-link', href: url.href, rel: 'noopener noreferrer', target: '_blank' },
                  h('bdi', null, url.hostname + (url.pathname === '/' ? '' : url.pathname.slice(0, 52) + (url.pathname.length > 52 ? '…' : '')))),
              ' · ', via === 'unseen' ? tr('No match in the tool results', 'Нет в результатах инструментов')
                : via === 'search' ? tr('Search result only', 'Только выдача поиска')
                : partial ? tr('Opened in part', 'Открыта часть страницы') : tr('Page opened', 'Страница открыта')))),
          proof.more && h('p', null, tr('Showing the first 24 links.', 'Показаны первые 24 ссылки.')),
          h('p', null, rows.length
            ? tr('Dots matched the links in this answer to search results and opened pages. Check the claims in the sources.',
              'Dots сверил адреса в ответе с выдачей поиска и открытыми страницами. Проверьте выводы по самим источникам.')
            : tr('The tools returned sources, but the reply has no direct links to check.',
              'Инструменты вернули источники. В ответе нет прямых ссылок для сверки.'))));
    }
