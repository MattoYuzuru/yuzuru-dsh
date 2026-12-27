import test from 'node:test';
import assert from 'node:assert/strict';
import { sileroSpeechText as speech } from '../core/voice-call/tts/silero-text.js';

test('ordinary replies keep Russian text and pronounce numerals throughout', () => {
  assert.equal(speech('Привет, всё хорошо?'), 'Привет, всё хорошо?');
  assert.equal(speech('Ответ: 42, а 2 + 2 = 4.'), 'Ответ: сорок два, а два плюс два равно четыре.');
  assert.equal(speech('У меня 2 задачи и 5 минут.'), 'У меня две задачи и пять минут.');
  assert.equal(speech('−7 °C в 09:05.'), 'минус семь градусов по Цельсию в девять ноль пять.');
  assert.equal(speech('Скидка 1,5%.'), 'Скидка одна целая пять десятых процента.');
  assert.equal(speech('2 021,01 ₽ и $2.50'), 'две тысячи двадцать один рубль одна копейка и два доллара пятьдесят центов');
});

test('calendar, code and mixed script text reach the model in Cyrillic', () => {
  assert.equal(speech('Сегодня 27.12.2026.'), 'Сегодня двадцать седьмое декабря две тысячи двадцать шестого года.');
  assert.equal(speech('GPT-4.1 и DeepSeek Harness.'), 'джи пи ти четыре точка один и дипсик харнесс.');
  assert.equal(speech('Код XH-0098.'), 'Код икс эйч ноль ноль девять восемь.');
});
