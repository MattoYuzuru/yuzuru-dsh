import test from 'node:test';
import assert from 'node:assert/strict';
import { createCompanionFromOnboarding } from '../core/domain/prime-bootstrap.js';

const repository = {
  async getSettings() { return {}; },
  async saveBot(bot) { return bot; },
  async saveSoul(soul) { return soul; },
  async saveTriggers() {},
  async saveSettings(settings) { return settings; },
  async appendChatMessage(message) { return message; },
};

test('first meeting follows the selected language and tone, including default prompts and memory title', async () => {
  for (const language of ['ru', 'en-US', undefined]) {
    const russian = language !== 'en-US';
    let note;
    const { manifest, soul, triggers, welcomeMessage } = await createCompanionFromOnboarding(
      repository, { botMemory: { upsert(row) { note = row; } } },
      {
        name: 'Max', language, tone: russian ? 'warm' : 'direct', firstMemory: 'Сохранить **точно**.',
        rhythms: [{ id: 'study', cronExpr: '0 18 * * *' }],
      },
    );
    assert.match(welcomeMessage.text, russian ? /^Привет! Я Max\./ : /^I'm Max\./);
    assert.equal(welcomeMessage.metadata.language, russian ? 'ru' : 'en');
    assert.match(manifest.description, russian ? /сроками/ : /deadlines/);
    assert.match(soul.identity, russian ? /помощник/ : /assistant/);
    assert.match(soul.rawMarkdown, russian ? /## Стиль общения/ : /## Tone & Voice/);
    assert.ok(soul.rawMarkdown.includes(soul.userContract));
    assert.ok(soul.antiGoals.every(rule => soul.rawMarkdown.includes(rule)));
    assert.match(triggers[0].promptTemplate, russian ? /учёбе/ : /LMS/);
    assert.match(note.title, russian ? /Заметка/ : /note/);
    assert.equal(note.content, 'Сохранить **точно**.');
  }
});

test('user-written descriptions and scheduled instructions survive onboarding untouched', async () => {
  const { manifest, triggers } = await createCompanionFromOnboarding(repository, {}, {
    name: 'Волна', language: 'ru', description: 'Research **ideas**.',
    rhythms: [{ id: 'study', cronExpr: '0 18 * * *', promptTemplate: 'Read my notes.' }],
  });
  assert.equal(manifest.description, 'Research **ideas**.');
  assert.equal(triggers[0].promptTemplate, 'Read my notes.');
});
