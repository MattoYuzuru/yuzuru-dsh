// An upstream exception may embed the request, an HTTP body, local paths,
// provider credentials or text taken from an untrusted tool. Persist only
// a stable reason and a message chosen here, including on the SSE path.
const messages = {
  cancelled: ['Запрос остановлен.', 'Request stopped.'],
  timeout: ['Ответ не успел прийти. Попробуйте сократить запрос или сменить модель.', 'The response timed out. Try a shorter prompt or another model.'],
  rate_limit: ['Достигнут лимит провайдера. Подождите или смените модель.', 'Provider limit reached. Wait a little or switch models.'],
  budget: ['Для ответа не хватило бюджета. Проверьте раздел «Модели и расходы».', 'Insufficient budget for the reply. Check Models and costs.'],
  context_limit: ['Запрос не помещается в контекст модели. Сократите текст или вложение либо выберите модель с большим окном.', 'The request exceeds the model’s context window. Shorten the message or attachment, or choose a model with a larger window.'],
  provider_auth: ['Провайдер отклонил запрос. Проверьте доступ к модели в Harness.', 'The provider refused this request. Check model access in Harness.'],
  provider_unavailable: ['Сервис модели временно недоступен. Повторите запрос позже или смените модель.', 'The model service is unavailable. Try again later or switch models.'],
  missing_model: ['Нет доступной модели. Проверьте выбор в разделе «Модели и расходы».', 'No model is available. Check the selection in Models and costs.'],
  missing_image: ['Фотография недоступна. Прикрепите её заново.', 'This photo is unavailable. Attach it again.'],
  vision_required: ['Выбранная модель не видит изображения. Выберите модель с поддержкой фото.', 'Choose a model that supports photos to read this image.'],
  search_unavailable: ['Не удалось выполнить веб-поиск. Проверьте подключение инструментов в Harness.', 'Live search is unavailable. Check your web tools in Harness.'],
  search_skipped: ['Модель не вызвала веб-поиск. Данные не проверены. Выберите модель с поддержкой инструментов.', 'The model skipped web search. The answer is unverified. Choose a tool-capable model.'],
  policy_denied: ['Запрос остановлен правилами доступа. Проверьте права бота.', 'Access rules stopped this request. Review this Dot’s permissions.'],
  unexpected_tool_request: ['Модель вернула вызов инструмента вместо ответа. Dots не выполнил этот вызов.', 'The model returned a tool request instead of an answer. Dots did not run that request.'],
  incomplete_response: ['Ответ оборвался. Неполный текст не сохранён. Попробуйте сократить запрос.', 'The response was interrupted. Incomplete text was discarded. Try a shorter prompt.'],
  response_unavailable: ['Не удалось получить ответ. Проверьте подключение или выберите другую модель.', 'No response was received. Check your connection or switch models.'],
};

function classify(error) {
  const hint = typeof error?.message === 'string' ? error.message.slice(0, 512) : '';
  const status = Number(error?.status ?? error?.statusCode);
  if (/^(?:Веб-поиск недоступен|Live search unavailable)/u.test(hint)) return 'search_unavailable';
  if (/^(?:Модель не вызвала веб-поиск|The model skipped web search)/u.test(hint)) return 'search_skipped';
  if (hint.startsWith('A photo is unavailable')) return 'missing_image';
  if (hint.startsWith('Selected model cannot see images')) return 'vision_required';
  if (hint === 'execution_provider_unavailable') return 'missing_model';
  if (hint === 'unexpected_tool_request') return 'unexpected_tool_request';
  if (error?.code === 'proactive_bots/policy_denied' && error.details?.reason === 'context_limit') return 'context_limit';
  if (error?.code === 'proactive_bots/policy_denied') return 'policy_denied';
  if (error?.code === 'proactive_bots/budget_exceeded') return 'budget';
  if (status === 429 || error?.code === 'proactive_bots/quota_exhausted' || /\b429\b|rate[_ -]limit|quota[_ -]exhausted/iu.test(hint)) return 'rate_limit';
  if ([401,403].includes(status) || /\b(?:401|403)\b|invalid_api_key/iu.test(hint)) return 'provider_auth';
  if ([408,504].includes(status) || ['TimeoutError', 'AbortError'].includes(error?.name) ||
      /timed?[_ -]?out|max_wall_clock_ms_exceeded|ETIMEDOUT/iu.test(hint)) return 'timeout';
  if ((status >= 500 && status <= 599) || /\b5\d\d\b|ECONN|ENOTFOUND|fetch failed/iu.test(hint)) return 'provider_unavailable';
  if (/incomplete|empty (?:output|llm result)|no output produced|LLM stream failed|non-success result/iu.test(hint)) return 'incomplete_response';
  return 'response_unavailable';
}

// The policy engine keeps internal reason codes for diagnostics. A missing
// catalog, a pinned route and a spending constraint need different remedies.
export function routeGuidance(route, prompt, needsVision) {
  const ru = /[А-Яа-яЁё]/u.test(prompt);
  if (route?.failoverStage === 'no_host_models') return ru
    ? 'Подключите модель в настройках Harness в разделе «Модели» и отправьте вопрос ещё раз.'
    : 'Open Harness settings, add a provider under Models, and send your question again.';
  if (needsVision) return ru ? 'Выберите модель с поддержкой фото или включите «Авто».'
    : 'Select an available vision model or switch to Auto.';
  if (route?.failoverStage === 'pinned_unavailable') return ru
    ? 'Эта модель сейчас недоступна для запроса. Выберите другую модель или включите «Авто».'
    : 'This model is unavailable for this request. Choose another model or switch to Auto.';
  if (route?.failoverStage === 'free_only_blocked') return ru
    ? 'В режиме без оплаты эта модель недоступна. Выберите бесплатную модель в разделе «Модели и расходы».'
    : 'This model is unavailable in free-only mode. Choose a free model under Models and costs.';
  if (route?.failoverStage === 'pause_and_ask') return ru
    ? 'Нет подходящей модели в пределах текущих лимитов. Проверьте раздел «Модели и расходы».'
    : 'No model is available within the current limits. Check Models and costs.';
  return route?.reason || (ru ? 'Нет доступной модели. Проверьте раздел «Модели и расходы».'
    : 'No model is available. Check Models and costs.');
}

export function chatFailure(error, prompt, { cancelled = false, privateSource = false } = {}) {
  let code = cancelled ? 'cancelled' : classify(error);
  if (privateSource && !['cancelled', 'timeout'].includes(code)) code = 'response_unavailable';
  return { code, text: messages[code][/[А-Яа-яЁё]/u.test(prompt) ? 0 : 1] };
}
