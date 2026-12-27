import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProactiveEventBus } from '../core/governor/event-bus.js';
import { ModelRouter } from '../core/execution/model-router.js';
import { MemoryProactiveRepository } from '../core/storage/repository.js';
import { CallSessionManager, DualBrainOrchestrator, TtsRouter } from '../core/voice-call/index.js';

const stopped = { type: 'finish', reason: { kind: 'stop' } };
const partial = 'Черновик недописан и';
const complete = 'Возьми карту и компас.';
const terminals = {
  stop: stopped,
  length: { type: 'finish', reason: { kind: 'length' } },
  max_tokens: { type: 'finish', reason: { kind: 'max_tokens' } },
  stopReason: { type: 'finish', stopReason: 'length' },
  finishReason: { type: 'finish', finishReason: 'content_filter' },
  reason: { type: 'finish', reason: 'content_filter' },
  failure: { type: 'finish', reason: { kind: 'error' } },
  error: { type: 'error', error: { message: 'unavailable' } },
};

for (const [name, terminal] of Object.entries(terminals)) {
  test('voice notes, final captions and next turn honor the provider terminal event ' + name, async t => {
    const repository = new MemoryProactiveRepository();
    const modelRouter = new ModelRouter();
    const eventBus = new ProactiveEventBus();
    const ramGuard = { check: async () => ({ allowed: true }) };
    const observed = [];
    let recover = false;
    const success = terminal === stopped;
    const ctx = { llm: { async prepareCall(config) {
      return { config, async *stream({ messages }) {
        observed.push(messages);
        yield { type: 'text-delta', text: recover || success ? complete : partial };
        yield recover ? stopped : terminal;
      } };
    } } };
    const manager = new CallSessionManager({
      modelRouter, repository, eventBus, ramGuard,
      orchestrator: new DualBrainOrchestrator({ ctx, modelRouter }),
      ttsRouter: new TtsRouter({ env: {}, ramGuard, defaultEngineId: 'browser-webspeech' }),
    });
    t.after(() => manager.dispose());
    const { callId } = await manager.startCall({ botId: 'one', language: 'ru' });
    const post = (turnId, text) => manager.handleAudioChunk({ callId, turnId, text });
    await post('voice', 'Что брать в поход?');
    const saved = await post('reference', 'Сохрани свой последний ответ в чат.');
    const composed = await post('draft', 'Напиши мне в чат план похода');
    const notes = await repository.listChatMessages('one');
    assert.equal(observed.length, 2);
    assert.deepEqual([saved.noteSaved, composed.noteSaved], [success, success]);
    assert.deepEqual(notes.map(note => note.text), success ? [complete, complete] : []);
    const captions = eventBus.eventsSince().filter(event => event.type === 'call.fast.delta' &&
      event.payload.turnId === 'voice' && event.payload.done);
    assert.ok(!captions.some(event => event.payload.fullText?.includes(partial)));
    recover = true;
    const next = await post('followup', 'А что ещё взять?');
    assert.equal(next.spokenText, complete);
    assert.equal(observed.length, 3);
    assert.ok(!JSON.stringify(observed.at(-1)).includes(partial));
  });
}
