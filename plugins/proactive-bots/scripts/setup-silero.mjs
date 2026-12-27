#!/usr/bin/env node
import { setupSilero } from '../core/voice-call/tts/silero-setup.js';

const ru = /^ru(?:$|[_-])/i.test(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '');
const say = (en, russian) => ru ? russian : en;
const license = 'CC BY-NC-SA 4.0 · https://creativecommons.org/licenses/by-nc-sa/4.0/';
const docs = 'docs/silero-setup.md';
const help = `Silero RU v5.6 · Silero Team · ${license}

For free personal, non-commercial use only. Apple Silicon, macOS 14+,
Node.js 24+, Homebrew uv and uv-managed CPython 3.13 required.
1. Read the license. If sharing, credit the authors, link the license,
   identify changes and share adaptations under the same terms.
2. In the Dots plugin directory, run the command below only if you agree.
   It downloads pinned PyPI wheels and the 148 MB model from Silero.
3. Reopen Voice settings and choose Silero v5 · RU (CPU).

Бесплатно для личного некоммерческого использования. Нужны Apple Silicon,
macOS 14+, Node.js 24+, uv из Homebrew и CPython 3.13 под управлением uv.
1. Прочитайте лицензию. При распространении укажите авторов, ссылку на
   лицензию и изменения. Для производных работ сохраните условия лицензии.
2. Если вы согласны, запустите команду ниже из папки плагина Dots.
   Она загрузит пакеты с PyPI и модель с сайта Silero (148 МБ).
3. Заново откройте настройки голоса и выберите Silero v5 · RU (CPU).

  node scripts/setup-silero.mjs --personal

${docs}`;

const steps = {
  venv: say('1/4  Creating a private Python environment…', '1/4  Создаю отдельное окружение Python…'),
  wheels: say('2/4  Installing verified PyPI wheels…', '2/4  Устанавливаю проверенные пакеты PyPI…'),
  download: say('3/4  Downloading Silero RU v5.6 (148 MB)…', '3/4  Загружаю Silero RU v5.6 (148 МБ)…'),
  integrity: say('4/4  Checking the model before installation…', '4/4  Проверяю модель перед установкой…'),
  cleanup: say('Check the temporary .setup-silero- folder. Cleanup was incomplete.',
    'Проверьте временную папку .setup-silero-. Очистка не завершилась.'),
};
const errors = {
  platform: say('Use native arm64 Node.js on Apple Silicon with macOS 14 or newer.',
    'Нужны macOS 14 или новее и Node.js для arm64 на Apple Silicon.'),
  exists: say('The destination already exists. Nothing was replaced. Check Voice settings.',
    'Папка назначения уже существует. Ничего не заменено. Проверьте настройки голоса.'),
  directory: say('Check directory ownership, permissions and symbolic links under ~/.local/share.',
    'Проверьте владельца, права и ссылки в ~/.local/share.'),
  lock: say('The dependency list failed verification. Get a fresh copy of the plugin.',
    'Не удалось проверить список зависимостей. Получите чистую копию плагина.'),
  uv: say('Install uv with Homebrew first.', 'Сначала установите uv через Homebrew.'),
  python: say('Install CPython with uv python install 3.13 first.',
    'Сначала установите CPython командой uv python install 3.13.'),
  venv: say('Check uv and its arm64 CPython 3.13 installation.',
    'Проверьте uv и установленный через него CPython 3.13 для arm64.'),
  wheels: say('Could not install pinned wheels. Check access to PyPI, disk space and package availability.',
    'Не удалось установить пакеты. Проверьте доступ к PyPI, место на диске и наличие нужных версий.'),
  imports: say('Could not load PyTorch and NumPy on this Mac.',
    'Не удалось загрузить PyTorch и NumPy на этом Mac.'),
  download: say('Could not download the full model. Check access to models.silero.ai and disk space.',
    'Модель не загружена целиком. Проверьте доступ к models.silero.ai и место на диске.'),
  integrity: say('The model failed verification. Installation stopped.',
    'Модель не прошла проверку. Установка остановлена.'),
  publish: say('Could not publish the installation. Check the destination and permissions.',
    'Не удалось завершить установку. Проверьте папку назначения и права доступа.'),
  cancelled: say('Cancelled.', 'Установка отменена.'),
};

const args = process.argv.slice(2);
if (args.length !== 1 || args[0] !== '--personal') {
  console.log(help);
  if (args.length !== 1 || !['-h', '--help'].includes(args[0])) process.exitCode = 2;
} else {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, cancel);
  try {
    console.log('Silero RU v5.6 · Silero Team · ' + license);
    await setupSilero({ personal:true, signal:controller.signal, progress(name) {
      if (steps[name]) console.log(steps[name]);
    } });
    console.log(say('Installed. Reopen Voice settings and choose Silero v5 · RU (CPU).',
      'Готово. Заново откройте настройки голоса и выберите Silero v5 · RU (CPU).'));
  } catch (error) {
    console.error((errors[error.message] || say('Setup failed.', 'Установка не удалась.')) + ' · ' + docs);
    process.exitCode = error.message === 'cancelled' ? 130 : 1;
  } finally {
    for (const signal of signals) process.off(signal, cancel);
  }
}
