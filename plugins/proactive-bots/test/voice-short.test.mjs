import test from 'node:test';
import assert from 'node:assert/strict';
import { callSpeechText } from '../core/voice-call/tts/speech-text.js';

test('a complete short number is pronounced in Russian without changing a caller’s transcript', () => {
  for (const [digits, expected] of [
    ['0', 'Ноль.'], ['9.', 'Девять.'], ['10?', 'Десять?'], ['19!', 'Девятнадцать!'],
    [' 23 ', 'Двадцать три.'], ['−50', 'Минус пятьдесят.'], ['-82', 'Минус восемьдесят два.'],
    ['+107', 'Плюс сто семь.'], ['610', 'Шестьсот десять.'], ['1000', 'Одна тысяча.'],
    ['2113', 'Две тысячи сто тринадцать.'], ['3062', 'Три тысячи шестьдесят два.'],
    ['9999', 'Девять тысяч девятьсот девяносто девять.'],
  ]) assert.equal(callSpeechText(digits, 'ru', 0, true), expected);
  for (let i = 0; i <= 9999; i++) assert.match(callSpeechText(String(i), 'ru', 0, true), /^[А-ЯЁ][а-яё]+( [а-яё]+)*\.$/u);
});

test('leave formatted, mixed, partial and non-Russian text alone', () => {
  for (const value of ['007','01','00','1,50','5.2','3 / 4','12 000','10000','10:00','60 ₽','11-й','23! Да.','+79000000000', '23\n12', '', null]) {
    assert.equal(callSpeechText(value, 'ru', 0, true), value);
  }
  for (const args of [['en', 0, true], ['auto', 0, true], ['ru', 1, true], ['ru', 0, false], ['ru', null, true]]) {
    assert.equal(callSpeechText('23', ...args), '23');
  }
});
