import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { miniCommandSchema, type MiniWord } from '@lingoweave/contracts';
import type { z } from 'zod';
import { missingGroupExamples } from './mini-example-selection.js';
import { MiniStore } from './mini-store.js';
import { savedMiniSentence, unixDate } from './mini-study.js';

const timezone = 'Asia/Shanghai';
const deck = [
  'bag',
  'book',
  'pen',
  'pencil',
  'key',
  'wallet',
  'coat',
  'hat',
  'phone',
  'ball',
  'cup',
].map((spelling) => ({
  spelling,
  meaning: `义项 ${spelling}`,
  phonetic: '',
}));
function examples(word: MiniWord, level: string) {
  const sentence = (english: string) => ({ word, english, chinese: `${level} 测试译文` });
  return {
    base: sentence(`This is my ${word.spelling}.`),
    usage: sentence(`Can I borrow your ${word.spelling}?`),
    extension: sentence(`I left my ${word.spelling} at home again.`),
  };
}

function fixture(t: TestContext, goal: number, size = goal, filename = ':memory:') {
  let clock = Date.parse('2026-11-17T02:00:00Z');
  const open = () => new MiniStore(filename, { timezone, now: () => new Date(clock) });
  let store = open();
  t.after(() => store.close());
  store.importLegacy({
    requestId: randomUUID(),
    ledger: { days: [] },
    reviewRecord: null,
    reviewHistory: [],
  });
  const act = (action: z.input<typeof miniCommandSchema>['action']) => {
    clock += 1000;
    return store.command(
      miniCommandSchema.parse({
        requestId: randomUUID(),
        expectedRevision: store.snapshot().revision,
        action,
      }),
    );
  };
  const day = () => {
    const state = store.snapshot();
    const active = state.ledger.days.find((item) => item.id === state.planning.activeDayId);
    assert.ok(active);
    return active;
  };
  const context = () => ({ target: 'daily' as const, dayId: day().id });
  const resize = (groupSize: number) =>
    act({
      type: 'set_long_term_plan',
      target: 'daily',
      plan: {
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        wordLimit: 10,
        newWordLimit: 5,
        dailyNewGoal: goal,
        groupSize,
        skipTranslation: true,
      },
    });
  resize(size);
  const begin = (extraGroupForDate?: string, words = deck) =>
    act({
      type: 'begin',
      target: 'daily',
      deck: words,
      timezone,
      flowVersion: 'sliding-window-v2',
      extraGroupForDate,
    });
  const review = () => {
    const due = Math.max(...store.snapshot().scheduling.flow.cards.map((card) => card.dueAt));
    clock = unixDate(due + 3600).getTime();
    act({
      type: 'begin',
      target: 'daily',
      deck,
      timezone,
      flowVersion: 'sliding-window-v2',
      intent: 'review',
    });
  };
  const spell = (session: 'review' | 'learning', typo = false) => {
    const submit = (word: MiniWord, answer: string) =>
      act({
        ...context(),
        session,
        type: 'submit_spelling',
        word,
        answer,
        advanceOnCorrect: false,
        advanceAfterCorrect: true,
      });
    if (typo) {
      const word = day()[session]?.queue[0];
      assert.ok(word);
      clock += 301_000;
      submit(word, 'typo');
      submit(word, word.spelling);
    }
    for (const word of day()[session]?.queue ?? []) submit(word, word.spelling);
  };
  const learn = () => {
    const count = day().flow?.groupTarget;
    assert.ok(count);
    for (let i = 0; i < count; i++) {
      const visit = day().flow?.window.visit;
      assert.ok(visit);
      act({
        ...context(),
        session: 'learning',
        type: 'window_familiar',
        visitId: visit.id,
        word: visit.word,
      });
    }
    spell('learning');
  };
  const finish = (result: 'clear' | 'fuzzy' | 'forgotten' | 'help' = 'clear', typo = false) => {
    for (const word of day().reviewWords) {
      const ctx = { ...context(), session: 'review' as const, word };
      if (result === 'help')
        act({
          ...ctx,
          type: 'record_exposure',
          source: 'audio',
          audioKind: 'sentence',
          kind: 'potentialHelp',
          focusIds: [],
        });
      if (result === 'fuzzy' || result === 'forgotten') {
        act({ ...ctx, type: 'choose_judgment', judgment: result });
        act({ ...ctx, type: 'advance_judgment' });
      }
    }
    for (const word of day().review?.queue ?? []) {
      const ctx = { ...context(), session: 'review' as const, word };
      act({ ...ctx, type: 'choose_judgment', judgment: 'clear' });
      act({ ...ctx, type: 'advance_judgment' });
    }
    spell('review', typo);
    act({ ...context(), type: 'complete_review' });
  };
  return {
    get store() {
      return store;
    },
    reopen() {
      store.close();
      store = open();
    },
    nextDay() {
      clock += 86_400_000;
    },
    day,
    context,
    act,
    begin,
    learn,
    review,
    finish,
    resize,
  };
}

test('only assigned words are read, with the current level at each group boundary', (t) => {
  const f = fixture(t, 3, 2);
  const reads: string[] = [];
  f.store.setExampleProvider((word, level) => {
    reads.push(word.spelling);
    return examples(word, level);
  });
  const date = f.store.planPreview({ deck, timezone }).planContext.date;
  assert.deepEqual(reads, []);
  f.begin();
  const original = deck.slice(0, 8).map((word) => examples(word, 'A1').base);
  assert.deepEqual(f.day().sentences, original);
  assert.deepEqual(f.day().writingPrompts, []);
  assert.deepEqual(f.store.snapshot().teaching.exposures, []);
  assert.equal(f.store.exampleInputVersion, 1);
  const sourceMessageId = randomUUID();
  f.store.aiCommand(
    {
      requestId: randomUUID(),
      expectedRevision: f.store.snapshot().revision,
      action: {
        type: 'remember_preference',
        target: 'daily',
        key: 'english_level',
        value: '当前 a2',
        sourceMessageId,
      },
    },
    { sourceMessageId },
  );
  f.act({ ...f.context(), type: 'pause', paused: true });
  f.begin();
  assert.equal(f.store.exampleInputVersion, 2);
  assert.deepEqual(f.day().sentences, original);
  assert.deepEqual(
    reads,
    deck.slice(0, 8).map((word) => word.spelling),
  );
  f.learn();
  assert.deepEqual(
    reads,
    deck.slice(0, 9).map((word) => word.spelling),
  );
  f.learn();
  f.begin(date);
  assert.deepEqual(
    reads,
    deck.map((word) => word.spelling),
  );
  assert.deepEqual(f.day().sentences, [
    ...original,
    ...deck.slice(8).map((word) => examples(word, 'A2').base),
  ]);
  assert.equal(f.store.exampleInputVersion, 2);
  const preference = f.store.snapshot().teaching.memories[0];
  assert.ok(preference);
  f.act({ type: 'forget_preference', target: 'daily', memoryId: preference.id, sourceMessageId });
  assert.equal(f.store.exampleInputVersion, 3);
});

test('resizing a sliding group binds the new candidate beyond the original window', (t) => {
  const f = fixture(t, 3, 2);
  f.store.setExampleProvider(examples);
  f.begin();
  const original = f.day().sentences;
  assert.equal(original.length, 8);
  f.resize(3);
  assert.deepEqual(f.day().sentences, [
    ...original,
    ...deck.slice(8, 9).map((word) => examples(word, 'A1').base),
  ]);
  assert.equal(f.day().flow?.window.members.length, 7);
  assert.deepEqual(f.store.snapshot().teaching.exposures, []);
});

test('extra practice and foreground retry reuse the original example beyond the initial candidate pool', (t) => {
  const f = fixture(t, 2, 3);
  const word = deck[9];
  assert.ok(word);
  const previous = { ...word, phonetic: 'old' };
  f.begin(undefined, [previous]);
  const saved = examples(previous, 'A1').base;
  f.act({ ...f.context(), type: 'add_sentences', sentences: [saved] });
  f.nextDay();
  f.store.setExampleProvider((item, level) =>
    item.spelling === word.spelling ? {} : examples(item, level),
  );
  f.begin();
  const date = f.day().flow?.targetDate;
  assert.ok(date);
  assert.ok(!f.day().flow?.candidates.some((item) => item.spelling === word.spelling));
  f.learn();
  const exposures = f.store.snapshot().teaching.exposures;
  f.begin(date);
  const original = { ...saved, word };
  const matches = f.day().sentences.filter((s) => s.word.spelling === word.spelling);
  assert.deepEqual(matches, [original]);
  assert.equal(f.day().flow?.completed.length, 2);
  assert.deepEqual(f.store.snapshot().teaching.exposures, exposures);

  // Reconstruct a group opened before historical examples were copied on expansion.
  const state = f.store.snapshot();
  const active = state.ledger.days.at(-1);
  assert.ok(active);
  active.sentences = active.sentences.filter((s) => s.word.spelling !== word.spelling);
  assert.deepEqual(
    missingGroupExamples(state, active, () => ({})),
    [original],
  );
});

test('explicit begin can recover the whole stalled group, including its allocated first visit', (t) => {
  const f = fixture(t, 2);
  f.store.setExampleProvider(() => ({}));
  f.begin();
  const flow = f.day().flow;
  assert.ok(flow?.window.visit);
  f.store.setExampleProvider(examples);
  assert.deepEqual(f.day().sentences, []);
  f.begin();
  assert.deepEqual(
    f.day().sentences,
    deck.slice(0, 8).map((word) => examples(word, 'A1').base),
  );
  assert.deepEqual(f.day().flow, flow);
  assert.deepEqual(f.store.snapshot().teaching.exposures, []);
  f.learn();
  assert.equal(f.day().flow?.completed.length, 2);
});

test('resuming a partially prepared group fills only unbound words without actual views', (t) => {
  const f = fixture(t, 3);
  f.store.setExampleProvider((word) => (word.spelling === 'book' ? examples(word, 'A1') : {}));
  f.begin();
  const word = f.day().flow?.window.visit?.word;
  assert.ok(word && word.spelling === 'bag');
  const ready = f.day().sentences;
  assert.equal(ready.length, 1);
  f.act({ ...f.context(), type: 'record_card_view', session: 'learning', word });
  f.act({ ...f.context(), type: 'pause', paused: true });
  const reads: string[] = [];
  f.store.setExampleProvider((item) => {
    reads.push(item.spelling);
    return examples(item, 'A2');
  });
  f.act({ ...f.context(), type: 'pause', paused: false });
  assert.deepEqual(
    reads,
    deck.slice(2, 9).map((word) => word.spelling),
  );
  assert.deepEqual(f.day().sentences, [
    ...ready,
    ...deck.slice(2, 9).map((item) => examples(item, 'A2').base),
  ]);
});

test('an unavailable or mismatched entry leaves only its word for foreground preparation', (t) => {
  const f = fixture(t, 3);
  f.store.setExampleProvider((word, level) => {
    if (word.spelling === 'bag') throw new Error('Library offline');
    if (word.spelling === 'book') return examples({ ...word, meaning: '预订' }, level);
    return examples({ ...word, phonetic: 'old' }, level);
  });
  f.begin();
  const ready = f.day().sentences;
  assert.deepEqual(
    ready,
    deck.slice(2, 9).map((word) => examples(word, 'A1').base),
  );
  const missing = deck.slice(0, 2).map((word) => examples(word, 'A1').base);
  const command = miniCommandSchema.parse({
    requestId: randomUUID(),
    expectedRevision: f.store.snapshot().revision,
    action: { ...f.context(), type: 'add_sentences', sentences: missing },
  });
  const authorization = { exampleGroup: { dayId: f.day().id, groupId: f.day().flow?.groupId } };
  f.store.aiCommand(command, authorization);
  f.store.aiCommand(command, authorization);
  assert.equal(f.store.exampleInputVersion, 2);
  assert.deepEqual(f.day().sentences, [...ready, ...missing]);
  f.learn();
  assert.equal(f.day().flow?.completed.length, 3);
});

test('reopening an already displayed card keeps its exact example and exposure', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'lingoweave-examples-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = fixture(t, 1, 1, join(directory, 'mini.sqlite'));
  f.store.setExampleProvider(examples);
  f.begin();
  const assigned = f.day().sentences;
  const shown = assigned[0];
  assert.ok(shown);
  const card = {
    ...f.context(),
    session: 'learning' as const,
    word: shown.word,
    type: 'record_card_view' as const,
  };
  f.act({ ...card, visibleSentence: shown });
  const original = f.store.snapshot().teaching.exposures;
  f.act({ ...f.context(), type: 'pause', paused: true });
  f.reopen();
  assert.equal(f.store.exampleInputVersion, 0);
  const replacement = examples(shown.word, 'B1').usage;
  f.store.setExampleProvider(() => ({ base: replacement }));
  f.begin();
  assert.deepEqual(f.day().sentences, assigned);
  assert.deepEqual(f.store.snapshot().teaching.exposures, original);
  assert.throws(() => f.act({ ...card, visibleSentence: replacement }));
  f.act({ ...card, visibleSentence: shown });
});

test('qualified meaning reviews progress independently of spelling and retain the original base', (t) => {
  const f = fixture(t, 1);
  f.begin();
  const word = f.day().learningWords[0];
  assert.ok(word);
  const { base, usage, extension } = examples(word, 'A1');
  f.act({ ...f.context(), type: 'add_sentences', sentences: [base] });
  f.learn();
  f.store.setExampleProvider(() => ({ usage, extension }));
  f.review();
  const learned = f.store.snapshot().ledger.days[0];
  assert.deepEqual(f.day().sentences, [base]);
  f.finish('clear', true);
  assert.equal(f.store.snapshot().scheduling.flow.events.at(-1)?.spelling, 'Again');
  f.review();
  assert.deepEqual(savedMiniSentence(f.store.snapshot(), word), usage);
  f.finish();
  f.review();
  assert.deepEqual(f.day().sentences, [extension]);
  for (const result of ['fuzzy', 'forgotten', 'help'] as const) {
    f.finish(result);
    f.review();
    assert.deepEqual(f.day().sentences, [base]);
    f.finish();
    f.review();
    assert.deepEqual(f.day().sentences, [usage]);
  }
  f.store.setExampleProvider(() => ({ usage }));
  f.finish();
  f.review();
  assert.deepEqual(f.day().sentences, [usage]);
  f.store.setExampleProvider(() => {
    throw new Error('Library offline');
  });
  f.finish();
  f.review();
  assert.deepEqual(f.day().sentences, [base]);
  assert.deepEqual(f.store.snapshot().ledger.days[0], learned);
});

test('review expansion and automatic next groups freeze only new assignments', (t) => {
  const f = fixture(t, 3);
  f.store.setExampleProvider(examples);
  f.begin();
  f.learn();
  f.review();
  f.finish();
  f.resize(1);
  f.review();
  const first = f.day().sentences[0];
  assert.ok(first);
  assert.deepEqual(first, examples(first.word, 'A1').usage);
  f.store.setExampleProvider((word) => examples(word, 'A2'));
  f.resize(2);
  const second = f.day().reviewWords[1];
  assert.ok(second);
  assert.deepEqual(f.day().sentences, [first, examples(second, 'A2').usage]);
  const previous = f.day().id;
  f.finish();
  assert.notEqual(f.day().id, previous);
  const last = f.day().reviewWords[0];
  assert.ok(last);
  assert.deepEqual(f.day().sentences, [examples(last, 'A2').usage]);
});
