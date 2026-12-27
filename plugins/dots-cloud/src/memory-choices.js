// Standalone Dots Cloud mirrors the desktop one-turn privacy choices from
// proactive-bots/core/memory/fact-extractor.js without importing the Mac plugin.
const NO_MEMORY = /(?:не (?:запоминай|сохраняй|записывай)|без сохранения|don['’]t (?:store|save|remember)|do not (?:store|save|remember)|off the record|\[REDACTED|(?:пароль|токен|секретный ключ|пин[- ]?код|код (?:подтверждения|из смс)|password|passphrase|api[ _-]?key|access[ _-]?token|secret[ _-]?key|one[- ]time code|seed phrase)(?:\s+(?:это|is))?[\s:=—-]+\S+)/iu;
// A one-turn opt-out must win even if it follows a long pasted document.
// "Don't store" alone prevents capture but may still ask about older records.
const BYPASS = /(?:^|[^\p{L}\p{N}])(?:off[ -]the[ -]record|(?:without (?:using )?|(?:do not|don['’]t|never) (?:use|read|access|consult) )(?:any |the |my |your |saved |stored |long[- ]term )*(?:memory|memories|chat history)|без (?:использования )?(?:(?:моей|твоей|долговременной|сохран[её]нной) )?памяти|не (?:используй(?:те)?|читай(?:те)?|учитывай(?:те)?) (?:(?:мою|свою|долговременную|сохран[её]нную) )?(?:память|историю (?:чата|переписки))|не обращай(?:ся|тесь) к памяти)(?![\p{L}\p{N}])/iu;

export function shouldBypassMemory(text) {
  return BYPASS.test(String(text ?? '').normalize('NFKC').replace(/\s+/gu, ' '));
}

export function shouldSkipMemory(text) {
  return shouldBypassMemory(text) || NO_MEMORY.test(String(text ?? '').normalize('NFKC').replace(/\s+/gu, ' '));
}
