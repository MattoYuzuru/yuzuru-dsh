import { referencesResources } from './parallel-plan.js';
import { requiresLiveSearch } from './chat-intent.js';

// An explicit visual question can be answered from the uploaded pixels alone.
// Only consider the owner's words. Text recognized inside the photo is untrusted.
export function imageQuestion(prompt) {
  if (typeof prompt !== 'string' || prompt.length > 560 || /[\r\n\x60]/u.test(prompt)
    || referencesResources(prompt) || requiresLiveSearch(prompt)
    || /найди|открой|проверь|запусти|сверь|предыдущ|прошл|диск|таблиц|в приложении|рабоч\p{L}* стол|\b(?:find|open|check|run|verify|previous|last|drive|sheet|desktop|app)\b/iu.test(prompt)) return false;
  return /(?:^|[^\p{L}])(?:фото\p{L}*|картинк\p{L}*|изображени\p{L}*|скрин\p{L}*|рисунк\p{L}*|снимк\p{L}*|photos?|images?|pictures?|screenshots?)(?!\p{L})/iu.test(prompt)
    && /(?:^|[^\p{L}])(?:что|кто|како\p{L}*|назови|опиши|прочитай|распознай|переведи|сколько|каки\p{L}*|what|who|which|read|name|describe|identify|translate|count|how many)(?!\p{L})/iu.test(prompt);
}
