// Optional fixtures for the real, disposable Dots runtime. The browser never
// receives a shortcut for injecting arbitrary messages or setting permissions.
export async function seedGallery(runtime, plugin, { english = false, questions = false } = {}) {
  const { localSurface, buildSurfaceFence } = await import(new URL('core/surfaces/protocol.js', plugin));
  const tr = (en, ru) => english ? en : ru;
  const now = Date.now();
  const after = minutes => new Date(now + minutes * 60_000).toISOString();
  const botId = 'bot_prime';
  if (!await runtime.repository.getBot(botId)) throw Error('Use --gallery without --empty');
  await runtime.repository.saveApproval({
    botId, id: 'apr_qa_dependable', riskTier: 'L3', actionType: 'qa.localDraft',
    title: tr('Add a study block to the plan', 'Добавить в план время на подготовку'),
    preview: tr('Tomorrow · 10:00–11:00 · Review notes', 'Завтра · 10:00–11:00 · Повторить конспект'),
    reason: tr('Demo request. No calendar is connected.', 'Тестовый запрос. Календарь не подключён.'),
    expiresAt: after(120),
  });
  const delivery = await runtime.repository.saveDelivery({
    botId, runId: 'run_qa_reading', title: tr('Three new articles for the weekend', 'Три новые статьи на выходные'),
    bodyMarkdown: tr('**Reading list**\n\n1. How memory works\n2. Spaced practice\n3. Better feedback',
      '**Подборка на выходные**\n\n1. Как устроена память\n2. Интервальные повторения\n3. Обратная связь'),
  });
  const autonomy = runtime.features?.autonomy;
  if (autonomy) {
    await autonomy.handle({ method: 'POST', body: {
      botId, area: 'assignments', action: 'create', activate: true,
      title: tr('Prepare for the study group', 'Подготовиться к семинару'),
      objective: tr('Turn the notes into a short study plan.', 'Составить короткий план подготовки по конспекту.'),
      successCriteria: [tr('Pick three topics', 'Выбрать три темы'), tr('Draft a practice question', 'Придумать вопрос для самопроверки')],
      startAt: after(180), deadlineAt: after(1440),
    } });
  }
  const prompt = questions
    ? tr('Let me choose a study plan.', 'Помоги выбрать план подготовки.')
    : tr('Show a demo cinema map for two people.', 'Покажи пример схемы зала для двоих.');
  const card = questions ? buildSurfaceFence({ fields: [
    { label: tr('How should we start?', 'С чего начнём?'), options: tr(['Short lecture', 'Practice', 'A quiz'], ['Короткая лекция', 'Практика', 'Тест']) },
    { label: tr('Available days', 'Свободные дни'), options: tr(['Monday', 'Wednesday', 'Saturday'], ['Пн', 'Ср', 'Сб']), multiple: true },
    { label: tr('What topic?', 'Какая тема?') },
  ] }) : localSurface(tr('/seats', '/места'));
  await runtime.repository.appendChatMessage({ botId, role: 'user', text: prompt });
  const message = await runtime.repository.appendChatMessage({
    botId, role: 'assistant', metadata: { beat: 'single' }, text: card,
  });
  if (!message.metadata?.surface) throw Error('Expected the repository to normalize an interactive card');
  return { message, delivery };
}

