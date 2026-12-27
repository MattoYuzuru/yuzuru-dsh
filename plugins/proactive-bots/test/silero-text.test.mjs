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

test('step counters use a genitive denominator including compound numbers', () => {
  const genitives = [
    'одного', 'двух', 'трёх', 'четырёх', 'пяти', 'шести', 'семи', 'восьми', 'девяти', 'десяти',
    'одиннадцати', 'двенадцати', 'тринадцати', 'четырнадцати', 'пятнадцати', 'шестнадцати',
    'семнадцати', 'восемнадцати', 'девятнадцати', 'двадцати', 'двадцати одного', 'двадцати двух',
    'двадцати трёх', 'двадцати четырёх',
  ];
  for (const [i, expected] of genitives.entries()) {
    assert.equal(speech('Шаг 1 из ' + (i + 1) + '.'), 'Шаг один из ' + expected + '.');
  }
  assert.equal(speech('Шаг 4 из 6.'), 'Шаг четыре из шести.');
  assert.equal(speech('Шаг 24 из 24.'), 'Шаг двадцать четыре из двадцати четырёх.');
  assert.equal(speech('от 2 000 до 5 321 ₽'), 'от двух тысяч до пяти тысяч трёхсот двадцати одного рубля');
  assert.equal(speech('через 1 мин и 2 с'), 'через одну минуту и две секунды');
  assert.equal(speech('около 1,5 км'), 'около одной целой пяти десятых километра');
});
