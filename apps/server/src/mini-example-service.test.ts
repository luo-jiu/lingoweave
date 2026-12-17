import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { z } from 'zod';
import {
  miniVocabularySnapshotSchema,
  type MiniAudioTarget,
  type MiniWord,
} from '@lingoweave/contracts';
import { buildApp } from './app.js';
import { CodexError } from './codex/transport.js';
import { MiniExampleLibrary, exampleSlots, validateExampleBatch } from './mini-example-library.js';
import { ExampleBatchCorrection } from './mini-example-model.js';
import { MiniExampleService } from './mini-example-service.js';
import { MiniStore } from './mini-store.js';

const word = { spelling: 'rain', meaning: '雨水', phonetic: '' };
const start = { action: 'start' as const, deckId: 'book-a1' };
const slots = z.enum(exampleSlots);
const promptSchema = z.array(
  z.object({
    index: z.number(),
    spelling: z.string(),
    slots: z.array(slots),
    avoid: z.array(z.string()),
  }),
);
function readTargets(prompt: string) {
  return promptSchema.parse(JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1)));
}
function answers(targets: z.infer<typeof promptSchema>) {
  return {
    items: targets.flatMap(({ index, spelling, slots }) =>
      slots.map((slot) => ({
        index,
        slot,
        english: 'We use ' + spelling + ' in ' + slot + '.',
        chinese: '这是中文例句。',
      })),
    ),
  };
}
const one = answers([{ index: 0, spelling: 'rain', slots: [...exampleSlots], avoid: [] }]);
test('all requested slots must validate together and cached material stays outside learning records', () => {
  const db = new MiniExampleLibrary(':memory:');
  const batch = [{ word, known: {} }];
  const first = one.items[0]!;
  const invalid = [
    one.items.slice(0, 2),
    [first, ...one.items],
    [...one.items.slice(1), { ...first, index: 1 }],
    [{ ...first, english: 'I like trains.' }, ...one.items.slice(1)],
    [{ ...first, chinese: 'English.' }, ...one.items.slice(1)],
    [{ ...first, english: 'We use RAIN in usage!' }, ...one.items.slice(1)],
  ];
  try {
    for (const items of invalid) {
      assert.throws(() => db.commit(batch, 'A1', { items }), ExampleBatchCorrection);
      assert.deepEqual(db.lookup(word, 'A1'), {});
    }
    db.commit(batch, 'A1', one);
    const known = db.lookup(word, 'A1');
    assert.ok(known.base && known.usage && known.extension);
    assert.deepEqual(Object.keys(db.lookup(word, 'A1', true)), ['base']);
    db.markAudioVerified('A1', known.usage);
    assert.deepEqual(db.lookup(word, 'A1', true).usage, known.usage);
    assert.deepEqual(db.lookup(word, 'A2'), {});
    assert.deepEqual(db.lookup({ ...word, meaning: '下雨' }, 'A1'), {});
    assert.throws(
      () => validateExampleBatch([{ word, known: { base: known.base } }], 'A1', one),
      ExampleBatchCorrection,
    );
    const second = { ...word, spelling: 'water' };
    // A collision at the end of a write must roll back every earlier row.
    const full = [second, word].map((w, index) => ({
      index,
      spelling: w.spelling,
      slots: [...exampleSlots],
      avoid: [],
    }));
    assert.throws(() => db.commit([{ word: second, known: {} }, ...batch], 'A1', answers(full)));
    assert.deepEqual(db.lookup(second, 'A1'), {});
    assert.deepEqual(db.lookup(word, 'A1'), known);
  } finally {
    db.close();
  }
});

type ServiceOptions = ConstructorParameters<typeof MiniExampleService>[1];
function fixture(t: TestContext, n: number) {
  const temp = mkdtempSync(join(tmpdir(), 'mini-prepare-examples-'));
  const file = join(temp, 'mini-examples.sqlite');
  const study = new MiniStore(':memory:');
  study.importLegacy({
    requestId: randomUUID(),
    ledger: { days: [] },
    reviewHistory: [],
    reviewRecord: null,
  });
  const words = Array.from({ length: n }, (_, i) => ({ ...word, spelling: 'word' + i }));
  const vocab = miniVocabularySnapshotSchema.parse({
    schemaVersion: 1,
    revision: 1,
    activeDeckId: start.deckId,
    activeOrder: 'random',
    activeWords: words,
    decks: [],
    sources: [],
  });
  const options: ServiceOptions = {
    study: () => study.snapshot(),
    vocabulary: () => vocab,
    inputVersion: () => study.exampleInputVersion + '/' + vocab.revision,
    audio: { prewarm: async () => ({ status: 'ready' }) },
    foregroundBusy: () => false,
    cwd: temp,
    retryDelayMs: 1,
    generate: async ({ prompt, accept }) => accept(answers(readTargets(prompt))),
  };
  const open = () => new MiniExampleService(new MiniExampleLibrary(file), options);
  let service = open();
  const begin = () =>
    study.command({
      requestId: randomUUID(),
      expectedRevision: study.snapshot().revision,
      action: {
        type: 'begin',
        target: 'daily',
        deck: words,
        timezone: 'Asia/Shanghai',
        flowVersion: 'sliding-window-v2',
      },
    });
  const add = (w: MiniWord) => {
    const day = study.snapshot().ledger.days.at(-1);
    assert.ok(day);
    study.command({
      requestId: randomUUID(),
      expectedRevision: study.snapshot().revision,
      action: {
        type: 'add_sentences',
        target: 'daily',
        dayId: day.id,
        sentences: [{ word: w, english: 'My old ' + w.spelling + '.', chinese: '原来的句子。' }],
      },
    });
  };
  t.after(async () => {
    await service.close();
    study.close();
    rmSync(temp, { recursive: true, force: true });
  });
  return {
    options,
    study,
    words,
    begin,
    add,
    vocab,
    get service() {
      return service;
    },
    async reopen() {
      await service.close();
      service = open();
      service.resume();
    },
  };
}

async function waitFor(condition: () => boolean) {
  const until = Date.now() + 8000;
  while (!condition()) {
    assert.ok(Date.now() < until, 'timed out waiting for example job');
    await delay(5);
  }
}

test('batch route limits text to two groups, yields audio and preserves old examples across a second run', async (t) => {
  const f = fixture(t, 45);
  f.begin();
  f.add(f.words[0]!);
  const before = f.study.snapshot();
  const token = 'x'.repeat(64);
  const app = buildApp({ mini: { store: f.study, token, examples: f.service } });
  t.after(() => app.close());
  const url = '/api/mini/examples/batch',
    headers = { authorization: 'Bearer ' + token };
  const calls: z.infer<typeof promptSchema>[] = [];
  const heard: MiniAudioTarget[] = [];
  let active = 0,
    peak = 0,
    speaking = 0,
    peakAudio = 0,
    busy = true;
  f.options.generate = async ({ model, effort, prompt, accept }) => {
    assert.equal(model, 'gpt-6.3-astra');
    assert.equal(effort, 'high');
    const targets = readTargets(prompt);
    calls.push(targets);
    peak = Math.max(peak, ++active);
    await delay(10);
    accept(answers(targets));
    active--;
  };
  f.options.audio.prewarm = async (target) => {
    if (busy) {
      busy = false;
      return { status: 'busy' };
    }
    peakAudio = Math.max(peakAudio, ++speaking);
    await Promise.resolve();
    heard.push(target);
    speaking--;
    return { status: 'ready' };
  };
  assert.equal((await app.inject({ method: 'POST', url, payload: start })).statusCode, 401);
  assert.equal(
    (await app.inject({ method: 'POST', url, headers, payload: { ...start, parallel: 50 } }))
      .statusCode,
    400,
  );
  assert.equal(
    (await app.inject({ method: 'POST', url, headers, payload: { ...start, deckId: 'wrong' } }))
      .statusCode,
    409,
  );
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await app.inject({ method: 'POST', url, headers, payload: start })).statusCode,
      200,
    );
  await waitFor(() => f.service.status()?.status !== 'running');
  assert.equal(f.service.status()?.status, 'completed');
  assert.equal(f.service.status()?.sentencesReady, 135);
  assert.equal(f.service.status()?.audioReady, 180);
  assert.equal(peak, 2);
  assert.equal(peakAudio, 1);
  assert.equal(heard.length, 180);
  assert.deepEqual(
    calls.map((batch) => batch.length),
    [20, 20, 5],
  );
  const old = calls.flat().find((item) => item.spelling === 'word0');
  assert.deepEqual(old?.slots, ['usage', 'extension']);
  assert.deepEqual(old?.avoid, ['My old word0.']);
  assert.equal(f.service.library.lookup(f.words[0]!, 'A1').base, undefined);
  assert.equal((await app.inject({ url, headers })).json().job.status, 'completed');
  await f.service.control(start);
  await waitFor(() => f.service.status()?.status !== 'running');
  assert.equal(f.service.status()?.status, 'completed');
  assert.equal(calls.length, 3);
  assert.deepEqual(f.study.snapshot(), before);
});

test('a foreground base committed during generation wins and is the only base sent to speech', async (t) => {
  const f = fixture(t, 1);
  f.begin();
  const targets: MiniAudioTarget[] = [];
  f.options.generate = async ({ prompt, accept }) => {
    f.add(f.words[0]!);
    accept(answers(readTargets(prompt)));
  };
  f.options.audio.prewarm = async (target) => {
    targets.push(target);
    return { status: 'ready' };
  };
  await f.service.control(start);
  await waitFor(() => f.service.status()?.status !== 'running');
  assert.equal(f.service.status()?.status, 'completed');
  assert.equal(f.service.library.lookup(f.words[0]!, 'A1').base, undefined);
  assert.equal(targets.length, 4);
  assert.ok(targets.some((t) => t.kind === 'sentence' && t.sentence.english === 'My old word0.'));
});

test('explicit stop survives reopening, a running job resumes only missing slots, and new plans reject late submissions', async (t) => {
  const f = fixture(t, 21);
  let pending = 0;
  const normal = f.options.generate!;
  f.options.generate = async (input) => {
    if (readTargets(input.prompt).length === 20) return normal(input);
    pending++;
    await delay(30000, undefined, { signal: input.signal });
  };
  await f.service.control(start);
  await waitFor(() => pending === 1 && f.service.status()?.sentencesReady === 60);
  await f.service.control({ action: 'stop' });
  await f.reopen();
  assert.equal(f.service.status()?.status, 'stopped');
  await f.service.control(start);
  await waitFor(() => pending === 2);
  const lengths: number[] = [];
  f.options.generate = async (input) => {
    lengths.push(readTargets(input.prompt).length);
    f.vocab.revision++;
    return normal(input);
  };
  await f.reopen();
  await waitFor(() => f.service.status()?.status === 'stopped');
  assert.deepEqual(lengths, [1]);
  assert.deepEqual(f.service.library.lookup(f.words[20]!, 'A1'), {});
  f.options.generate = normal;
  await f.service.control(start);
  await waitFor(() => f.service.status()?.status !== 'running');
  assert.equal(f.service.status()?.status, 'completed');
  assert.equal(f.service.status()?.sentencesReady, 63);
});

test('one retry on a transient failure, no silent model fallback or loop on a permanent error', async (t) => {
  const f = fixture(t, 80);
  let calls = 0,
    voice = 0;
  f.options.generate = async () => {
    calls++;
    throw new CodexError('CODEX_MODEL_UNAVAILABLE', 'no model');
  };
  await f.service.control(start);
  await waitFor(() => f.service.status()?.status !== 'running');
  assert.equal(calls, 2);
  assert.equal(f.service.status()?.status, 'incomplete');
  const normal = async (input: Parameters<NonNullable<ServiceOptions['generate']>>[0]) => {
    calls++;
    if (calls === 3) throw new Error('temporary failure');
    input.accept(answers(readTargets(input.prompt)));
  };
  f.options.generate = normal;
  f.options.audio.prewarm = async () => {
    if (++voice === 1) throw new Error('temporary failure');
    return { status: 'created' };
  };
  await f.service.control(start);
  await waitFor(() => f.service.status()?.status !== 'running');
  assert.equal(calls, 7);
  assert.equal(voice, 321);
  assert.equal(f.service.status()?.status, 'completed');
});
