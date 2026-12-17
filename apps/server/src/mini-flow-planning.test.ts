import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  miniCommandSchema,
  miniPlanPreviewSchema,
  type MiniVocabularyImport,
  type MiniWord,
} from '@lingoweave/contracts';
import { z } from 'zod';
import { buildApp } from './app.js';
import { LearningError } from './learning-store.js';
import { MiniVocabularyStore } from './mini-vocabulary-store.js';
import { MiniStore } from './mini-store.js';
import { beginMiniFlowLearning } from './mini-flow.js';
import { applyMiniPlannedAction } from './mini-planning.js';
import {
  nextFlowDay,
  observeMiniFlowScheduling,
  recordFlowSchedule,
  repairMiniReviewPromptSchedules,
  validateMiniFlowScheduling,
} from './mini-flow-scheduler.js';
import {
  currentMiniWindow,
  currentTranslation,
  miniPreparationWords,
  miniWritingWords,
  miniWritingPreparation,
  swiftTime,
} from './mini-study.js';

const timezone = 'Asia/Shanghai';
const words: MiniWord[] = Array.from({ length: 18 }, (_, index) => ({
  spelling: `term${index}`,
  meaning: `词义${index}`,
  phonetic: '',
}));
type Action = z.input<typeof miniCommandSchema>['action'];
async function fixture(t: TestContext, goal: number, size: number) {
  const directory = await mkdtemp(join(tmpdir(), 'lingoweave-flow-plan-'));
  const filename = join(directory, 'mini.sqlite');
  let date = new Date('2026-11-17T02:00:00Z');
  let store = new MiniStore(filename, { timezone, now: () => date });
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  store.importLegacy({
    requestId: randomUUID(),
    ledger: { days: [] },
    reviewRecord: null,
    reviewHistory: [],
    timezone,
  });
  const act = (action: Action, advanceClock = true) => {
    if (advanceClock) date = new Date(date.getTime() + 1000);
    return store.command(
      miniCommandSchema.parse({
        requestId: randomUUID(),
        expectedRevision: store.snapshot().revision,
        action,
      }),
    );
  };
  const day = () => {
    const snapshot = store.snapshot();
    const result = snapshot.ledger.days.find((item) => item.id === snapshot.planning.activeDayId);
    assert.ok(result);
    return result;
  };
  const context = () => ({ target: 'daily' as const, dayId: day().id });
  const begin = (extra: Partial<Extract<Action, { type: 'begin' }>> = {}) =>
    act({
      type: 'begin',
      target: 'daily',
      deck: words,
      timezone,
      flowVersion: 'sliding-window-v2',
      ...extra,
    });
  const preview = (deck = words) => store.planPreview({ deck, timezone }).planContext;
  const prepare = () => {
    const missing = miniPreparationWords(day()).filter(
      (word) => !day().sentences.some((sentence) => sentence.word.spelling === word.spelling),
    );
    if (missing.length)
      act({
        ...context(),
        type: 'add_sentences',
        sentences: missing.map((word) => ({
          word,
          english: `This is ${word.spelling}.`,
          chinese: '这是学习例句。',
        })),
      });
  };
  const visit = () => {
    const result = currentMiniWindow(day())?.visit;
    assert.ok(result);
    return result;
  };
  const memory = (remembered = true) => {
    const current = visit();
    const ctx = {
      ...context(),
      session: 'learning' as const,
      word: current.word,
      visitId: current.id,
    };
    if (current.stage === 0) act({ ...ctx, type: 'window_advance', remembered });
    else {
      act({ ...ctx, type: 'window_choose', remembered });
      act({ ...ctx, type: 'window_advance' });
    }
  };
  const finishMemory = () => {
    prepare();
    for (let i = 0; i < 1000 && currentMiniWindow(day())?.visit; i++) memory();
    assert.ok(day().learning);
  };
  const finishSpelling = (session: 'review' | 'learning' = 'learning') => {
    const groupCount = day().flow?.groups.length ?? 0;
    for (
      let i = 0;
      i < 200 && (session === 'review' ? day().review : day().learning)?.phase === 'spelling';
      i++
    ) {
      const word = (session === 'review' ? day().review : day().learning)?.queue[0];
      assert.ok(word);
      act({
        ...context(),
        session,
        type: 'submit_spelling',
        word,
        answer: word.spelling,
        advanceOnCorrect: false,
      });
      act({ ...context(), session, type: 'advance_spelling', word });
    }
    const current = day();
    const spelled =
      session === 'review'
        ? current.review
        : (current.learning ?? current.flow?.groups[groupCount]?.spelling);
    assert.equal(spelled?.phase, 'finished');
  };
  const judgeClear = (word: MiniWord) => {
    const ctx = { ...context(), session: 'review' as const, word };
    act({ ...ctx, type: 'choose_judgment', judgment: 'clear' });
    act({ ...ctx, type: 'advance_judgment' });
  };
  const startWriting = () => {
    const current = day();
    const targets = miniWritingWords(current);
    const prompts = targets.flatMap((word, index) => {
      if (current.writingPrompts?.some((prompt) => prompt.sentence.word.spelling === word.spelling))
        return [];
      const direction = current.directions[index];
      assert.ok(direction);
      return [
        {
          id: randomUUID(),
          sentence: {
            word,
            english: `Please use ${word.spelling} today.`,
            chinese: '请在今天使用它。',
          },
          direction,
          focusIds: [],
        },
      ];
    });
    for (let i = 0; i < prompts.length; i += 10)
      act({ ...context(), type: 'publish_writing', prompts: prompts.slice(i, i + 10) });
    act({ ...context(), type: 'complete_learning' });
  };
  const translate = () => {
    const task = currentTranslation(day());
    assert.ok(task);
    act({
      ...context(),
      type: 'submit_translation',
      taskId: task.id,
      answer: '真实的隔离测试答案',
    });
    act({ ...context(), type: 'advance_translation', taskId: task.id });
  };
  const group = () => {
    finishMemory();
    finishSpelling();
    startWriting();
    while (day().phase === 'translation') translate();
  };
  act({
    type: 'set_long_term_plan',
    target: 'daily',
    plan: {
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      wordLimit: 1,
      newWordLimit: 1,

      dailyNewGoal: goal,
      groupSize: size,
    },
  });
  return {
    filename,
    get store() {
      return store;
    },
    act,
    day,
    context,
    begin,
    preview,
    prepare,
    visit,
    memory,
    finishMemory,
    finishSpelling,
    judgeClear,
    startWriting,
    translate,
    group,
    setDate(value: string) {
      date = new Date(value);
    },
    reopenWithFiveWordWindow(admission: 'unversioned' | 'fixed' = 'unversioned') {
      const state = store.snapshot();
      const current = state.ledger.days.find((day) => day.id === state.planning.activeDayId);
      assert.ok(current?.flow);
      const flow = current.flow;
      flow.window.size = 5;
      if (admission === 'unversioned') delete flow.groupAdmission;
      else flow.groupAdmission = 'fixed';
      if (!flow.goalReached) {
        assert.equal(flow.window.events.length, 0);
        flow.window.members.splice(5);
        current.learningWords.splice(5);
        flow.candidateIndex = current.learningWords.length;
        flow.candidates.splice(flow.dailyNewGoal + 5);
        beginMiniFlowLearning(current, flow.groupStartedAt);
      }
      store.close();
      const db = new DatabaseSync(filename);
      db.prepare('UPDATE mini_state SET body=? WHERE id=1').run(JSON.stringify(state));
      db.close();
      store = new MiniStore(filename, { timezone, now: () => date });
    },
    reopen(oldGroupSize?: number) {
      if (oldGroupSize) {
        // Reconstruct the previous release: every due word had been assigned to this run
        // while the user's saved group size was smaller.
        const state = store.snapshot();
        const original = state.ledger.days.find((day) => day.id === state.planning.activeDayId);
        assert.ok(original?.flow);
        original.flow.groupSize = oldGroupSize;
        state.planning.longTerm.groupSize = oldGroupSize;
        store.close();
        const db = new DatabaseSync(filename);
        db.prepare('UPDATE mini_state SET body=? WHERE id=1').run(JSON.stringify(state));
        db.exec('PRAGMA user_version=10');
        db.close();
      } else store.close();
      store = new MiniStore(filename, { timezone, now: () => date });
    },
  };
}

test('a saved fixed group keeps its five-word window until the next group starts with seven', async (t) => {
  const f = await fixture(t, 16, 8);
  f.begin();
  f.reopenWithFiveWordWindow('fixed');
  f.prepare();
  f.memory();
  const previous = f.day().flow!.window;
  const prepared = miniPreparationWords(f.day());
  assert.equal(previous.size, 5);
  assert.deepEqual(
    previous.members.map((member) => member.word),
    words.slice(0, 5),
  );
  f.reopen();
  f.begin();
  assert.deepEqual(f.day().flow?.window, previous);
  assert.deepEqual(miniPreparationWords(f.day()), prepared);
  f.group();
  const next = f.day().flow!.window;
  assert.equal(next.size, 7);
  assert.equal(next.gap, 3);
  assert.deepEqual(
    next.members.map((member) => member.word),
    words.slice(8, 15),
  );
  assert.equal(f.day().flow?.groupAdmission, 'sliding');
  assert.deepEqual(miniPreparationWords(f.day()), words.slice(8, 18));
  f.reopen();
  assert.deepEqual(f.day().flow?.window, next);
});

test('writing prepared in a legacy window survives restart and binds only to the words that enter group spelling', async (t) => {
  const f = await fixture(t, 3, 3);
  f.begin();
  f.reopenWithFiveWordWindow();
  f.prepare();
  const pool = miniWritingPreparation(f.day());
  assert.equal(pool.words.length, 7);
  assert.deepEqual(miniWritingWords(f.day()), []);
  const prompts = pool.words.map((word, index) => ({
    id: randomUUID(),
    sentence: {
      word,
      english: `We discussed ${word.spelling} today.`,
      chinese: '今天讨论了这个词。',
    },
    direction: pool.directions[index]!,
    focusIds: [],
  }));
  const publish = { ...f.context(), type: 'publish_writing' as const, prompts };
  const plan = f.store.snapshot().planning.longTerm;
  f.act({ type: 'set_long_term_plan', target: 'daily', plan: { ...plan, skipTranslation: true } });
  assert.throws(() => f.act(publish));
  f.act({ type: 'set_long_term_plan', target: 'daily', plan: { ...plan, skipTranslation: false } });
  // AI reads all seven candidate words, but its second batch will arrive during spelling.
  const candidateRequest = miniCommandSchema.parse({
    requestId: randomUUID(),
    expectedRevision: f.store.snapshot().revision,
    action: publish,
  });
  const auth = { writingGroupId: f.day().flow!.groupId, writingCandidates: pool };
  f.act({ ...publish, prompts: prompts.slice(0, 4) });
  f.reopen();
  assert.equal(f.day().flow?.writingDrafts?.length, 4);
  assert.deepEqual(f.day().writingPrompts, []);
  assert.deepEqual(f.day().translation, []);
  f.memory(true); // First word stays in the window; the next word passes it.
  for (let i = 0; i < 3; i++) {
    const visit = f.visit();
    f.act({
      ...f.context(),
      type: 'window_familiar',
      session: 'learning',
      word: visit.word,
      visitId: visit.id,
    });
  }
  const actual = miniWritingWords(f.day());
  assert.deepEqual(actual, [words[1], words[5], words[6]]);
  assert.notEqual(f.day().directions[0], prompts[1]?.direction);
  const badBatch = miniCommandSchema.parse({
    ...candidateRequest,
    requestId: randomUUID(),
    action: {
      ...publish,
      prompts: [{ ...prompts[0], sentence: { ...prompts[0]!.sentence, word: words[17] } }],
    },
  });
  assert.throws(() => f.store.aiCommand(badBatch, auth));
  assert.equal(f.day().writingPrompts?.length, 1);
  const saved = f.store.aiCommand(candidateRequest, auth);
  assert.equal(f.store.aiCommand(candidateRequest, auth).revision, saved.revision);
  const worksheet = f.day().writingPrompts ?? [];
  assert.equal(f.day().flow?.writingDrafts, undefined);
  assert.deepEqual(
    worksheet.map((item) => item.id),
    actual.map((word) => prompts.find((item) => item.sentence.word.spelling === word.spelling)?.id),
  );
  assert.deepEqual(
    worksheet.map((item) => item.direction),
    f.day().directions,
  );
  assert.deepEqual(f.day().translation, []);
  f.finishSpelling();
  f.act({ ...f.context(), type: 'complete_learning' });
  assert.equal(currentTranslation(f.day())?.sentence.english, worksheet[0]?.sentence.english);
});

test('self-reported familiarity releases a window slot once and still requires spelling and confirmed translation', async (t) => {
  const f = await fixture(t, 2, 2);
  f.begin();
  f.prepare();
  const first = f.visit();
  const shortcut = (visit: typeof first) => ({
    ...f.context(),
    type: 'window_familiar' as const,
    session: 'learning' as const,
    word: visit.word,
    visitId: visit.id,
  });
  const request = miniCommandSchema.parse({
    requestId: randomUUID(),
    expectedRevision: f.store.snapshot().revision,
    action: { ...shortcut(first), draft: 'my draft' },
  });
  assert.throws(
    () => f.store.aiCommand(request),
    (error) => error instanceof LearningError && error.code === 'MINI_AI_ACTION_FORBIDDEN',
  );
  const acknowledged = f.store.command(request);
  f.reopen();
  assert.deepEqual(f.store.command(request), acknowledged);
  const second = f.visit();
  assert.deepEqual(second.word, words[1]);
  assert.deepEqual(f.day().flow?.groupWords, [first.word]);
  assert.deepEqual(
    f.day().flow?.window.members.map((m) => m.word),
    words.slice(1, 8),
  );
  const events = f.day().flow?.window.events;
  assert.equal(events?.length, 1);
  assert.deepEqual(
    events?.map(({ word, stage, selfReportedFamiliar, draft }) => ({
      word,
      stage,
      selfReportedFamiliar,
      draft,
    })),
    [{ word: first.word, stage: 0, selfReportedFamiliar: true, draft: 'my draft' }],
  );
  assert.throws(() => f.act(shortcut(first)));
  assert.throws(() => f.act({ ...shortcut(second), word: first.word }));
  assert.deepEqual(f.store.snapshot(), acknowledged);

  f.act(shortcut(second));
  assert.equal(f.day().flow?.window.visit, null);
  assert.deepEqual(f.day().learning?.words, [first.word, second.word]);
  assert.equal(f.day().learning?.spellingAttempts.length, 0);
  assert.throws(() => f.act({ ...f.context(), type: 'complete_learning' }));
  assert.equal(f.preview().completedNewCount, 0);
  assert.equal(f.store.snapshot().scheduling.flow.events.length, 0);
  f.finishSpelling();
  f.startWriting();
  assert.deepEqual(miniWritingWords(f.day()), [first.word, second.word]);
  assert.equal(f.preview().completedNewCount, 0);
  f.translate();
  assert.equal(f.preview().completedNewCount, 1);
  f.translate();
  assert.equal(f.preview().completedNewCount, 2);
  f.setDate('2026-11-17T16:00:00Z');
  assert.equal(f.preview().dueCount, 2);
});

test('one slot left still rotates seven words, and only ten passes count after restart and extra practice', async (t) => {
  const f = await fixture(t, 10, 20);
  f.begin({ intent: 'learn' });
  f.prepare();
  assert.deepEqual(
    f.day().sentences.map((s) => s.word),
    words.slice(0, 16),
  );
  const familiar = () => {
    const { word, id } = f.visit();
    f.act({ ...f.context(), type: 'window_familiar', session: 'learning', word, visitId: id });
  };
  for (const word of words.slice(0, 9)) {
    assert.deepEqual(f.visit().word, word);
    familiar();
  }
  assert.equal(f.day().flow?.groupWords.length, 9);
  assert.deepEqual(
    f.day().flow?.window.members.map((m) => m.word),
    words.slice(9, 16),
  );
  for (const word of words.slice(9, 13)) {
    assert.deepEqual(f.visit().word, word);
    f.memory();
  }
  assert.deepEqual(f.visit().word, words[9]);
  assert.equal(f.visit().stage, 1);
  f.memory(false);
  const pending = f.day().flow?.window;
  f.reopen();
  f.begin({ intent: 'learn' });
  assert.deepEqual(f.day().flow?.window, pending);
  const last = f.visit().word;
  assert.deepEqual(last, words[13]);
  familiar();
  const qualified = [...words.slice(0, 9), last];
  assert.deepEqual(f.day().learning?.words, qualified);
  assert.deepEqual(miniWritingWords(f.day()), qualified);
  const carried = f.day().flow!.window.members;
  assert.equal(carried.length, 6);
  assert.ok(carried.some((member) => member.stage === 1));
  assert.equal(f.preview().completedNewCount, 0);
  f.finishSpelling();
  f.act({ ...f.context(), type: 'skip_group_translation', groupId: f.day().flow!.groupId });
  assert.equal(f.preview().completedNewCount, 10);
  assert.deepEqual(
    f.day().flow?.completed.map((item) => item.word),
    qualified,
  );
  assert.equal(f.preview().extraGroupWordCount, 8);
  f.reopen();
  f.begin({ intent: 'learn', extraGroupForDate: f.preview().date });
  assert.deepEqual(f.day().flow?.window.members.slice(0, 6), carried);
  assert.equal(f.day().flow?.window.members.length, 7);
  assert.equal(f.day().flow?.groupTarget, 8);
  assert.equal(miniPreparationWords(f.day()).length, 8);
  assert.equal(f.preview().completedNewCount, 10);
  f.finishMemory();
  f.finishSpelling();
  f.act({ ...f.context(), type: 'skip_group_translation', groupId: f.day().flow!.groupId });
  assert.equal(f.preview().completedNewCount, 18);
  assert.equal(f.preview().canStartExtraGroup, false);
  assert.equal(f.day().flow?.window.members.length, 0);
});

test('a maximum group can retain 56 writing drafts across restart and bind only the 50 passes', async (t) => {
  const f = await fixture(t, 50, 50);
  const deck = Array.from({ length: 60 }, (_, i) => ({
    spelling: `entry${i}`,
    meaning: `词义${i}`,
    phonetic: '',
  }));
  f.begin({ deck });
  f.prepare();
  const pool = miniWritingPreparation(f.day());
  assert.deepEqual(pool.words, deck.slice(0, 56));
  const prompts = pool.words.map((word, index) => ({
    id: randomUUID(),
    sentence: { word, english: `Please use ${word.spelling} today.`, chinese: '请在今天使用它。' },
    direction: pool.directions[index]!,
    focusIds: [],
  }));
  for (let i = 0; i < prompts.length; i += 10)
    f.act({ ...f.context(), type: 'publish_writing', prompts: prompts.slice(i, i + 10) });
  f.reopen();
  assert.equal(f.day().flow?.writingDrafts?.length, 56);
  for (let i = 0; i < 50; i++) {
    const { word, id } = f.visit();
    f.act({ ...f.context(), type: 'window_familiar', session: 'learning', word, visitId: id });
  }
  const day = f.day();
  assert.deepEqual(day.learning?.words, deck.slice(0, 50));
  assert.deepEqual(
    day.writingPrompts?.map((p) => p.sentence.word),
    day.learning?.words,
  );
  assert.equal(day.flow?.writingDrafts, undefined);
});

test('v2 correct spelling can advance in the same command without discarding retry evidence', async (t) => {
  const f = await fixture(t, 3, 3);
  f.begin();
  f.prepare();
  f.finishMemory();
  const first = f.day().learning?.queue[0];
  const second = f.day().learning?.queue[1];
  const third = f.day().learning?.queue[2];
  assert.ok(first && second && third);
  const submit = (word: MiniWord, answer: string, automatic = true) =>
    f.act({
      ...f.context(),
      session: 'learning',
      type: 'submit_spelling',
      word,
      answer,
      ...(automatic ? { advanceOnCorrect: false, advanceAfterCorrect: true } : {}),
    });

  submit(first, 'wrong');
  assert.equal(f.day().learning?.spellingState, 'correcting');
  assert.deepEqual(f.day().learning?.queue[0], first);
  submit(first, ` ${first.spelling.toUpperCase()} `);
  const corrected = f.day().learning;
  assert.deepEqual(corrected?.queue, [second, third, first]);
  assert.equal(corrected?.spellingState, 'awaitingFirst');
  assert.equal(corrected?.spellingPromptAt, corrected?.spellingAttempts.at(-1)?.submittedAt);
  assert.deepEqual(
    corrected?.spellingAttempts.map(({ word, kind, correct }) => ({ word, kind, correct })),
    [
      { word: first, kind: 'first', correct: false },
      { word: first, kind: 'correction', correct: true },
    ],
  );
  f.reopen();
  assert.deepEqual(f.day().learning, corrected);

  submit(second, second.spelling, false);
  assert.equal(f.day().learning?.spellingState, 'readyToAdvance');
  assert.deepEqual(f.day().learning?.queue[0], second);
  f.act({ ...f.context(), type: 'advance_spelling', session: 'learning', word: second });
  submit(third, third.spelling);
  assert.deepEqual(f.day().learning?.queue, [first]);
  submit(first, first.spelling);
  assert.equal(f.day().learning?.phase, 'finished');
  assert.equal(f.day().learning?.spellingAttempts.at(-1)?.encounter, 2);
  assert.equal(f.day().phase, 'learning');
});

test('an unconfirmed legacy skip reopens for correction and later practice is saved without extra weight', async (t) => {
  const f = await fixture(t, 1, 1);
  f.begin();
  f.finishMemory();
  const word = f.day().learning?.queue[0];
  assert.ok(word);
  const prompt = { ...f.context(), session: 'learning' as const, word };
  const submit = (answer: string) =>
    f.act({ ...prompt, type: 'submit_spelling', answer, advanceAfterCorrect: true });
  for (let round = 1; round <= 3; round++) {
    submit('miss');
    if (round < 3) submit(word.spelling);
  }
  const saved = f.store.snapshot();
  const session = saved.ledger.days.at(-1)?.learning;
  const miss = session?.spellingAttempts.at(-1);
  assert.ok(session && miss);
  session.spellingState = 'skipped';
  session.spellingSkips = [{ word, round: 3, at: miss.submittedAt }];
  f.store.close();
  const db = new DatabaseSync(f.filename);
  db.prepare('UPDATE mini_state SET body=? WHERE id=1').run(JSON.stringify(saved));
  db.close();
  f.reopen();
  const upgraded = f.store.snapshot();
  assert.equal(upgraded.revision, saved.revision + 1);
  assert.deepEqual(f.day().learning, { ...session, spellingState: 'correcting' });
  assert.throws(() => f.act({ ...prompt, type: 'advance_spelling' }));
  f.reopen();
  assert.deepEqual(f.store.snapshot(), upgraded);
  submit(word.spelling);
  for (let round = 4; round <= 6; round++) {
    submit('miss');
    if (round === 5) f.reopen();
    assert.equal(f.day().learning?.spellingState, 'correcting');
    submit(word.spelling);
    assert.equal(f.day().learning?.spellingDraft, '');
    assert.equal(f.day().learning?.phase, 'spelling');
  }
  submit(word.spelling);
  assert.equal(f.day().learning?.phase, 'finished');
  assert.deepEqual(f.day().learning?.spellingSkips, session.spellingSkips);
  f.startWriting();
  f.translate();
  const finished = f.store.snapshot();
  const evidence = finished.assessmentSources[0]?.learningEvidence;
  assert.ok(evidence);
  assert.deepEqual(evidence.spellingAttempts, f.day().flow?.groups[0]?.spelling.spellingAttempts);
  assert.deepEqual(
    z
      .object({ firstSpellingErrors: z.number(), weightedFirstSpellingErrors: z.number() })
      .parse(evidence.evidenceCounts),
    { firstSpellingErrors: 6, weightedFirstSpellingErrors: 4 },
  );
  f.reopen();
  assert.deepEqual(f.store.snapshot(), finished);
  assert.equal(f.preview().completedNewCount, 1);
});

test('v2 plans separate daily completion goal and group size from old first-view limits across two real SQLite groups', async (t) => {
  const f = await fixture(t, 4, 2);
  f.begin();
  f.prepare();
  assert.equal(f.preview().effective.dailyNewGoal, 4);
  assert.equal(f.preview().effective.groupSize, 2);
  assert.equal(f.day().flow?.groupTarget, 2);
  assert.equal(f.day().learningWords.length, 7);
  assert.equal(f.preview().completedNewCount, 0);
  f.finishMemory();
  assert.equal(f.day().studiedWords.length, 2);
  assert.equal(f.preview().completedNewCount, 0);
  f.finishSpelling();
  f.startWriting();
  assert.equal(f.preview().completedNewCount, 0);
  f.translate();
  assert.equal(f.preview().completedNewCount, 1);
  assert.equal(f.preview().remainingNewCount, 3);
  f.translate();
  assert.equal(f.day().flow?.groupIndex, 2);
  assert.equal(f.preview().completedNewCount, 2);
  f.group();
  assert.equal(f.preview().completedNewCount, 4);
  assert.equal(f.preview().remainingNewCount, 0);
  assert.equal(f.day().paused, true);
  assert.equal(f.day().flow?.window.members.length, 6);
  const saved = f.store.snapshot();
  f.reopen();
  assert.deepEqual(f.store.snapshot(), saved);
});

test('one explicit click extends the preserved window for one group, including a last short group', async (t) => {
  const f = await fixture(t, 1, 2);
  const deck = words.slice(0, 4);
  const date = f.preview(deck).date;
  const extra = () => f.begin({ deck, extraGroupForDate: date });
  const unchanged = f.store.snapshot();
  assert.equal(f.preview([]).todayCompleted, false);
  assert.throws(
    extra,
    (error) => error instanceof LearningError && error.code === 'MINI_PLAN_CONFLICT',
  );
  assert.deepEqual(f.store.snapshot(), unchanged);
  f.begin({ deck });
  f.reopenWithFiveWordWindow();
  f.prepare();
  f.group();
  const dayId = f.day().id;
  const tail = structuredClone(f.day().flow?.window.members);
  assert.equal(tail?.length, 3);
  const preview = f.preview(deck);
  assert.equal(preview.todayCompleted, true);
  assert.equal(preview.newCount, 0);
  assert.equal(preview.canStartExtraGroup, true);
  assert.equal(preview.extraGroupWordCount, 2);
  assert.equal(preview.activeExtraGroupWordCount, undefined);
  assert.equal(
    preview.pendingGroups.some((day) => day.dayId === dayId),
    false,
  );
  const request = miniCommandSchema.parse({
    requestId: randomUUID(),
    expectedRevision: f.store.snapshot().revision,
    action: {
      type: 'begin',
      target: 'daily',
      flowVersion: 'sliding-window-v2',
      deck,
      timezone,
      extraGroupForDate: date,
    },
  });
  const accepted = f.store.command(request);
  assert.deepEqual(f.store.command(request), accepted);
  assert.throws(
    extra,
    (error) => error instanceof LearningError && error.code === 'MINI_PLAN_CONFLICT',
  );
  assert.deepEqual(f.store.snapshot(), accepted);
  assert.equal(f.day().id, dayId);
  assert.deepEqual(f.day().flow?.window.members, tail);
  assert.equal(f.day().flow?.groupTarget, 2);
  assert.equal(f.preview(deck).canContinue, true);
  assert.equal(f.preview(deck).canStartExtraGroup, false);
  f.memory();
  const visit = f.visit();
  f.reopen();
  f.begin({ deck });
  assert.deepEqual(f.visit(), visit);
  f.finishMemory();
  f.finishSpelling();
  f.startWriting();
  f.translate();
  assert.equal(f.preview(deck).completedNewCount, 2);
  assert.equal(f.preview(deck).activeExtraGroupWordCount, 2);
  f.translate();
  assert.equal(f.day().flow?.completed.length, 3);
  assert.equal(f.day().paused, true);
  assert.equal(f.preview(deck).extraGroupWordCount, 1);
  extra();
  assert.equal(f.day().flow?.groupTarget, 1);
  assert.equal(f.preview(deck).activeExtraGroupWordCount, 1);
  f.group();
  assert.equal(f.day().phase, 'finished');
  assert.deepEqual(
    f.day().flow?.groups.map((group) => group.words.length),
    [1, 2, 1],
  );
  assert.equal(f.preview(deck).completedNewCount, 4);
  assert.equal(f.preview(deck).activeExtraGroupWordCount, undefined);
  assert.equal(f.preview(deck).todayCompleted, true);
  assert.equal(f.preview(deck).canStartExtraGroup, false);
  assert.equal(f.preview(deck).effective.dailyNewGoal, 1);
  assert.deepEqual(f.store.snapshot().planning.longTerm, unchanged.planning.longTerm);
  assert.deepEqual(f.store.snapshot().planning.dailyOverrides, []);
  f.setDate('2026-11-18T02:00:00Z');
  assert.equal(f.preview(deck).todayCompleted, false);
  assert.equal(f.preview(deck).remainingNewCount, 1);
  assert.equal(f.preview(deck).dueCount, 4);
  assert.throws(
    extra,
    (error) => error instanceof LearningError && error.code === 'MINI_PLAN_CONFLICT',
  );
});

test('adding twenty words after an older group reuses four examples and prepares only the 26 reachable candidates', async (t) => {
  const f = await fixture(t, 10, 20);
  const deck = Array.from({ length: 60 }, (_, index) => ({
    spelling: `practice${index}`,
    meaning: `词义${index}`,
    phonetic: '',
  }));
  f.begin({ deck });
  f.reopenWithFiveWordWindow();
  f.begin({ deck });
  f.prepare();
  for (let i = 0; i < 10; i++) {
    const { word, id } = f.visit();
    f.act({ ...f.context(), type: 'window_familiar', session: 'learning', word, visitId: id });
  }
  f.finishSpelling();
  const oldGroup = f.day().flow!;
  f.act({ ...f.context(), type: 'skip_group_translation', groupId: oldGroup.groupId });
  const completed = f.day().flow!.groups[0]!.words;
  assert.equal(completed.length, 10);
  assert.deepEqual(miniPreparationWords(f.day()), []);
  f.reopenWithFiveWordWindow();
  const carried = f.day().flow!.window.members;
  assert.equal(carried.length, 4);
  assert.deepEqual(f.day().flow!.candidates, deck.slice(0, 15));
  f.begin({ deck, extraGroupForDate: f.preview(deck).date });
  const day = f.day();
  const targets = miniPreparationWords(day);
  assert.equal(day.flow!.groupAdmission, 'sliding');
  assert.deepEqual(day.flow!.candidates, deck.slice(0, 37));
  assert.equal(day.flow!.window.size, 7);
  assert.equal(day.flow!.window.members.length, 7);
  assert.deepEqual(day.flow!.window.members.slice(0, carried.length), carried);
  assert.equal(day.flow!.groupTarget, 20);
  assert.equal(targets.length, 26);
  assert.equal(new Set(targets.map((word) => word.spelling)).size, 26);
  assert.ok(targets.every((word) => !completed.some((old) => old.spelling === word.spelling)));
  assert.ok(!targets.some((word) => word.spelling === deck[36]?.spelling));
  assert.equal(
    targets.filter((word) => day.sentences.some((s) => s.word.spelling === word.spelling)).length,
    4,
  );
  assert.equal(f.preview(deck).completedNewCount, 10);
  assert.throws(() =>
    f.act({
      ...f.context(),
      type: 'add_sentences',
      sentences: [{ word: deck[36]!, english: 'Out of scope.', chinese: '范围以外。' }],
    }),
  );
  f.reopen();
  assert.deepEqual(miniPreparationWords(f.day()), targets);
});

test('an extra group extends its existing material pool and a new day starts a fresh window on the regular allowance', async (t) => {
  const f = await fixture(t, 1, 3);
  f.begin();
  f.prepare();
  f.group();
  const regular = f.day();
  const pool = regular.flow!.candidates;
  f.begin({ extraGroupForDate: f.preview().date });
  assert.ok(f.day().flow!.candidates.length > pool.length);
  assert.deepEqual(f.day().flow!.candidates.slice(0, pool.length), pool);
  assert.equal(miniPreparationWords(f.day()).length, 9);
  assert.deepEqual(f.day().sentences, regular.sentences);
  f.prepare();
  f.memory();
  const saved = f.day();
  f.setDate('2026-11-18T02:00:00Z');
  assert.equal(f.preview().dueCount, 1);
  assert.equal(f.preview().canStartExtraGroup, false);
  f.begin();
  assert.equal(f.day().phase, 'review');
  const word = f.day().review?.queue[0];
  assert.ok(word);
  f.act({ ...f.context(), session: 'review', word, type: 'choose_judgment', judgment: 'clear' });
  f.act({ ...f.context(), session: 'review', word, type: 'advance_judgment', markWrong: false });
  f.finishSpelling('review');
  f.act({ ...f.context(), type: 'complete_review' });
  assert.notEqual(f.day().id, saved.id);
  assert.deepEqual(
    f.store.snapshot().ledger.days.find((day) => day.id === saved.id)?.flow,
    saved.flow,
  );
  assert.equal(f.day().flow?.window.sequence, 0);
  assert.ok(f.day().flow?.window.members.every((item) => item.stage === 0));
  f.prepare();
  assert.equal(f.day().flow?.groupTarget, 1);
  assert.equal(f.day().flow?.extraGroupTarget, undefined);
  f.group();
  assert.equal(f.preview().todayCompleted, true);
  assert.equal(f.preview().completedNewCount, 1);
});

test('extra practice can start a fresh run from an expanded deck after the old run is finished', async (t) => {
  const f = await fixture(t, 1, 2);
  const deck = words.slice(0, 4);
  f.begin({ deck: deck.slice(0, 1) });
  f.prepare();
  f.group();
  assert.equal(f.day().phase, 'finished');
  const old = f.day().id;
  assert.equal(f.preview(deck).canStartExtraGroup, true);
  f.begin({ deck, extraGroupForDate: f.preview(deck).date });
  assert.notEqual(f.day().id, old);
  assert.equal(f.day().flow?.groupTarget, 2);
  f.prepare();
  f.group();
  assert.equal(f.preview(deck).completedNewCount, 3);
  assert.equal(f.preview(deck).extraGroupWordCount, 1);
});

test('a review-only day with no due words differs from one whose due review finished today', async (t) => {
  const f = await fixture(t, 1, 1);
  const deck = words.slice(0, 1);
  const reviewOnly = () =>
    f.act({
      type: 'set_today_plan',
      target: 'daily',
      date: f.preview(deck).date,
      timezone,
      mode: 'reviewOnly',
      wordLimit: 1,
      newWordLimit: 0,
    });
  reviewOnly();
  assert.equal(f.preview(deck).todayCompleted, false);
  f.act({ type: 'clear_today_plan', target: 'daily', date: f.preview(deck).date, timezone });
  f.begin({ deck });
  f.prepare();
  f.group();
  f.setDate('2026-11-18T02:00:00Z');
  reviewOnly();
  f.begin({ deck });
  const word = f.day().review?.queue[0];
  assert.ok(word);
  f.act({ ...f.context(), session: 'review', word, type: 'choose_judgment', judgment: 'clear' });
  f.act({ ...f.context(), session: 'review', word, type: 'advance_judgment', markWrong: false });
  f.finishSpelling('review');
  assert.equal(f.preview(deck).todayCompleted, false);
  f.act({ ...f.context(), type: 'complete_review' });
  assert.equal(f.preview(deck).todayCompleted, true);
  assert.equal(f.preview(deck).canStartExtraGroup, false);
});

test('v2 all due words precede new learning, newGroup cannot bypass pending review, and yesterday’s tail restarts from full cards', async (t) => {
  const f = await fixture(t, 7, 7);
  f.begin();
  f.reopenWithFiveWordWindow();
  f.prepare();
  f.group();
  const oldId = f.day().id;
  const tail = structuredClone(f.day().flow?.window.members);
  assert.equal(tail?.length, 4);
  f.setDate('2026-11-18T02:00:00Z');
  f.reopen();
  assert.equal(f.preview().completedNewCount, 0);
  assert.equal(f.preview().dueCount, 7);
  assert.equal(f.preview().pendingGroups.length, 0);
  assert.throws(
    () => f.begin({ dayId: oldId }),
    (error) => error instanceof LearningError && error.code === 'MINI_PLAN_CONFLICT',
  );
  f.begin();
  assert.equal(f.day().phase, 'review');
  assert.equal(f.day().reviewWords.length, 7);
  assert.equal(f.day().learningWords.length, 0);
  const reviewId = f.day().id;
  const before = f.store.snapshot();
  let refused = false;
  try {
    f.begin({ newGroup: true });
  } catch (error) {
    assert.ok(error instanceof LearningError && error.code === 'MINI_PLAN_CONFLICT');
    refused = true;
    assert.deepEqual(f.store.snapshot(), before);
  }
  if (!refused) {
    assert.equal(f.day().phase, 'review');
    assert.equal(f.day().id, reviewId);
  }
  assert.throws(
    () => f.act({ target: 'daily', dayId: oldId, type: 'pause', paused: false }),
    (error) => error instanceof LearningError,
  );
  for (let i = 0; i < 7; i++) {
    const word = f.day().review?.queue[0];
    assert.ok(word);
    f.act({ ...f.context(), type: 'choose_judgment', session: 'review', word, judgment: 'clear' });
    f.act({ ...f.context(), type: 'advance_judgment', session: 'review', word, markWrong: false });
  }
  assert.equal(f.day().phase, 'review');
  assert.equal(f.day().review?.phase, 'spelling');
  f.finishSpelling('review');
  f.act({ ...f.context(), type: 'complete_review' });
  assert.equal(f.day().phase, 'learning');
  f.reopen();
  const plan = f.preview();
  assert.equal(plan.pendingDayId, reviewId);
  assert.equal(plan.canContinue, true);
  assert.equal(plan.hasDueReviews, false);
  assert.equal(plan.remainingNewCount, 7);
  const previous = f.store.snapshot().ledger.days.find((item) => item.id === oldId);
  assert.ok(previous?.archivedAt);
  assert.deepEqual(previous.flow?.window.members, tail);
  assert.equal(f.day().flow?.targetDate, plan.date);
  assert.equal(f.day().flow?.groupTarget, 7);
  assert.equal(f.visit().stage, 0);
  assert.equal(f.day().flow?.window.events.length, 0);
  assert.equal(f.preview().completedNewCount, 0);
});

for (const mode of ['normal', 'reviewOnly', 'rest'] as const) {
  test(`due reviews settle and continue by group, including an incomplete last group (${mode})`, async (t) => {
    const reviewOnly = mode === 'reviewOnly';
    const f = await fixture(t, 7, 7);
    f.begin();
    f.prepare();
    f.group();
    f.setDate('2026-11-18T02:00:00Z');
    f.act({
      type: 'set_today_plan',
      target: 'daily',
      date: f.preview().date,
      timezone,
      mode,
      wordLimit: 7,
      newWordLimit: reviewOnly ? 0 : 2,
      groupSize: 3,
      dailyNewGoal: reviewOnly ? 0 : 2,
    });
    f.begin({ deck: words.slice(10), overrideRest: mode === 'rest' });
    const mixedId = f.day().id;
    const studied = new Set<string>();
    for (const size of [3, 3, 1]) {
      const group = f.day();
      assert.equal(group.phase, 'review');
      assert.equal(group.paused, false);
      assert.equal(group.reviewWords.length, size);
      assert.equal(f.preview().dueCount, 7 - studied.size);
      assert.equal(f.preview().hasDueReviews, true);
      for (const word of group.reviewWords) {
        assert.equal(studied.has(word.spelling), false);
        studied.add(word.spelling);
        f.act({
          ...f.context(),
          session: 'review',
          type: 'choose_judgment',
          word,
          judgment: 'clear',
        });
        f.act({ ...f.context(), session: 'review', type: 'advance_judgment', word });
      }
      assert.equal(f.day().review?.queue.length, size);
      f.finishSpelling('review');
      const command = miniCommandSchema.parse({
        requestId: randomUUID(),
        expectedRevision: f.store.snapshot().revision,
        action: { ...f.context(), type: 'complete_review' },
      });
      const after = f.store.command(command);
      assert.deepEqual(f.store.command(command), after);
      f.reopen();
      assert.deepEqual(f.store.snapshot(), after);
      const reviews = after.scheduling.flow.events.filter((e) => e.kind === 'review');
      assert.deepEqual(new Set(reviews.map((e) => e.word.spelling)), studied);
      assert.equal(reviews.length, studied.size * 2); // One judgment and one spelling result per word.
      if (studied.size < 7) {
        assert.equal(f.day().phase, 'review');
        assert.equal(after.ledger.days.find((d) => d.id === mixedId)?.learningWords.length, 0);
      }
    }
    assert.equal(f.preview().dueCount, 0);
    if (reviewOnly) {
      assert.equal(f.day().phase, 'finished');
      assert.equal(f.preview().todayCompleted, true);
    } else {
      assert.equal(f.day().id, mixedId);
      assert.equal(f.day().phase, 'learning');
      assert.ok(f.visit());
      assert.ok(words.slice(10).some((word) => word.spelling === f.visit().word.spelling));
    }
  });
}
const rejectsPlanAction = (error: unknown) =>
  error instanceof LearningError && error.code === 'MINI_PLAN_CONFLICT';

test('Finish consumes an early balanced date even when supported spelling keeps its original ideal date', async (t) => {
  const f = await fixture(t, 2, 2);
  const seed = f.store.snapshot();
  const base = swiftTime(new Date('2026-12-01T02:00:00Z'));
  // Equal ideal dates put the second word one day earlier to balance the workload.
  for (const word of words.slice(0, 2)) {
    for (const offset of [0, 2, 4]) {
      const at = base + offset * 86400;
      recordFlowSchedule(seed, {
        id: randomUUID(),
        word,
        kind: 'review',
        sourceId: randomUUID(),
        occurredAt: at,
        recordedAt: at,
        timezone,
        meaning: 'Good',
        spelling: offset === 0 ? null : 'Good',
        evidence: 'self_report',
        nextDay: false,
        reasons: ['先前复习'],
      });
    }
  }
  const early = seed.scheduling.flow.cards[1];
  assert.ok(early && early.dueAt < seed.scheduling.flow.cards[0]!.dueAt);
  const now = early.dueAt + 12 * 3600;
  f.setDate(new Date((now + 978307200) * 1000).toISOString());
  const restoreVersion13 = (snapshot: typeof seed) => {
    f.store.close();
    const db = new DatabaseSync(f.filename);
    db.prepare('UPDATE mini_state SET body = ? WHERE id = 1').run(JSON.stringify(snapshot));
    db.exec('PRAGMA user_version = 13');
    db.close();
    f.reopen();
  };
  restoreVersion13(seed);
  f.begin({ intent: 'review' });
  assert.deepEqual(f.day().reviewWords, [early.word]);
  f.judgeClear(early.word);
  f.finishSpelling('review');
  const completed = f.act({ ...f.context(), type: 'complete_review' });
  assert.equal(f.preview().dueCount, 0);
  assert.equal(f.preview().canStartReview, false);
  assert.equal(f.day().phase, 'finished');
  const card = completed.scheduling.flow.cards.at(-1);
  assert.ok(card);
  assert.equal(card.idealDueAt, early.idealDueAt);
  assert.equal(card.dueAt, nextFlowDay(now, timezone));
  assert.deepEqual(card.spelling, early.spelling);
  assert.throws(() => f.begin({ intent: 'review' }), rejectsPlanAction);

  // Version 13 kept today's allocation and opened another group in the Finish transaction.
  const legacy = structuredClone(completed);
  const oldCard = legacy.scheduling.flow.cards.at(-1)!;
  oldCard.dueAt = early.dueAt;
  legacy.scheduling.flow.changes.at(-1)!.after = structuredClone(oldCard);
  const started = legacy.ledger.days.at(-1)!.reviewFinishedAt!;
  applyMiniPlannedAction(
    legacy,
    {
      type: 'begin',
      target: 'daily',
      intent: 'review',
      timezone,
      deck: [],
      flowVersion: 'sliding-window-v2',
    },
    started,
    started,
    timezone,
  );
  const duplicate = legacy.ledger.days.at(-1)!;
  assert.deepEqual(duplicate.reviewWords, [early.word]);
  restoreVersion13(legacy);
  const repaired = f.store.snapshot();
  assert.equal(f.preview().dueCount, 0);
  assert.equal(f.preview().pendingGroups.length, 0);
  assert.equal(repaired.planning.activeDayId, completed.planning.activeDayId);
  assert.equal(repaired.planning.sessions.at(-1)?.pauseReason, 'ended');
  assert.ok(repaired.ledger.days.at(-1)?.archivedAt);
  assert.deepEqual(repaired.ledger.days.at(-1)?.review, duplicate.review);
  assert.deepEqual(repaired.ledger.days[0], completed.ledger.days[0]);
  assert.deepEqual(repaired.scheduling.flow.cards, completed.scheduling.flow.cards);
  assert.deepEqual(repaired.scheduling.flow.events, completed.scheduling.flow.events);
  assert.deepEqual(repaired.scheduling.flow.changes.slice(0, -1), legacy.scheduling.flow.changes);
  f.reopen();
  assert.deepEqual(f.store.snapshot(), repaired);

  // An answer in the already opened group must remain resumable after the repair.
  applyMiniPlannedAction(
    legacy,
    {
      type: 'choose_judgment',
      target: 'daily',
      dayId: duplicate.id,
      session: 'review',
      word: early.word,
      judgment: 'clear',
    },
    started,
    started,
    timezone,
  );
  restoreVersion13(legacy);
  assert.deepEqual(f.day(), duplicate);
  assert.equal(f.preview().dueCount, 1);
  f.act({ ...f.context(), session: 'review', type: 'advance_judgment', word: early.word });
  f.finishSpelling('review');
  f.act({ ...f.context(), type: 'complete_review' });
  assert.equal(f.preview().dueCount, 0);
  f.setDate(new Date((card.dueAt + 978307200) * 1000).toISOString());
  assert.equal(f.preview().dueCount, 2);
});

async function smallReviewWithSixDue(t: TestContext) {
  const f = await fixture(t, 6, 6);
  f.begin({ deck: words.slice(0, 6) });
  f.prepare();
  f.group();
  f.act({
    type: 'set_long_term_plan',
    target: 'daily',
    plan: { ...f.store.snapshot().planning.longTerm, groupSize: 2 },
  });
  f.setDate('2026-11-18T02:00:00Z');
  f.begin({ intent: 'review' });
  assert.equal(f.day().reviewWords.length, 2);
  assert.equal(f.preview().dueCount, 6);
  return f;
}

test('saving a larger group immediately extends an opened review before its first answer', async (t) => {
  const f = await smallReviewWithSixDue(t);
  const original = f.day();
  const first = original.review?.queue[0];
  assert.ok(first);
  f.act({ ...f.context(), word: first, session: 'review', type: 'record_card_view' });
  const recorded = f.store.snapshot();
  f.act({
    type: 'set_long_term_plan',
    target: 'daily',
    plan: { ...recorded.planning.longTerm, groupSize: 4 },
  });
  const resized = f.day();
  assert.equal(resized.id, original.id);
  assert.equal(resized.reviewWords.length, 4);
  assert.deepEqual(resized.reviewWords.slice(0, 2), original.reviewWords);
  assert.deepEqual(resized.reviewSteps.slice(0, 2), original.reviewSteps);
  assert.equal(resized.reviewSteps.length, 4);
  assert.deepEqual(resized.review?.queue, resized.reviewWords);
  assert.deepEqual(resized.review?.words, resized.reviewWords);
  assert.deepEqual(resized.review?.judgmentEvents, []);
  assert.ok(
    resized.reviewWords.every((word) =>
      resized.sentences.some((sentence) => word.spelling === sentence.word.spelling),
    ),
  );
  assert.deepEqual(f.store.snapshot().teaching.exposures, recorded.teaching.exposures);
  assert.deepEqual(f.store.snapshot().scheduling.flow, recorded.scheduling.flow);
  assert.equal(f.preview().dueCount, 6);
});

test('today’s smaller group releases surplus words for the next group and takes precedence over the weekly plan', async (t) => {
  const f = await smallReviewWithSixDue(t);
  const original = f.day();
  const date = f.preview().date;
  f.act({
    type: 'set_today_plan',
    target: 'daily',
    date,
    timezone,
    mode: 'normal',
    wordLimit: 1,
    newWordLimit: 1,
    groupSize: 1,
  });
  assert.equal(f.day().id, original.id);
  assert.deepEqual(f.day().reviewWords, original.reviewWords.slice(0, 1));
  assert.deepEqual(f.day().review?.queue, f.day().reviewWords);
  assert.equal(f.preview().dueCount, 6);
  f.act({
    type: 'set_long_term_plan',
    target: 'daily',
    plan: { ...f.store.snapshot().planning.longTerm, groupSize: 10 },
  });
  assert.equal(f.preview().effective.groupSize, 1);
  assert.deepEqual(f.day().reviewWords, original.reviewWords.slice(0, 1));
  const first = f.day().review?.queue[0];
  assert.ok(first);
  f.judgeClear(first);
  f.finishSpelling('review');
  f.act({ ...f.context(), type: 'complete_review' });
  assert.notEqual(f.day().id, original.id);
  assert.deepEqual(f.day().reviewWords, original.reviewWords.slice(1));
  assert.equal(f.preview().dueCount, 5);
  f.act({ type: 'clear_today_plan', target: 'daily', date, timezone });
  assert.equal(f.preview().effective.groupSize, 10);
  assert.equal(f.day().reviewWords.length, 5);
  assert.deepEqual(f.day().reviewWords.slice(0, 1), original.reviewWords.slice(1));
  assert.equal(f.preview().dueCount, 5);
});

test('reentering an unanswered review adopts a larger plan saved by a previous release', async (t) => {
  const f = await smallReviewWithSixDue(t);
  const original = f.day();
  // Persist the mismatch left by the older plan save path, which updated settings but not review targets.
  const previous = f.store.snapshot();
  previous.planning.longTerm.groupSize = 4;
  const db = new DatabaseSync(f.filename);
  db.prepare('UPDATE mini_state SET body=? WHERE id=1').run(JSON.stringify(previous));
  db.close();
  f.reopen();
  assert.equal(f.preview().effective.groupSize, 4);
  assert.equal(f.day().reviewWords.length, 2);
  f.begin({ intent: 'review' });
  assert.equal(f.day().id, original.id);
  assert.equal(f.day().reviewWords.length, 4);
  assert.deepEqual(f.day().reviewWords.slice(0, 2), original.reviewWords);
  assert.equal(f.preview().dueCount, 6);
  const repaired = f.store.snapshot();
  f.reopen();
  assert.deepEqual(f.store.snapshot(), repaired);
});

test('review resizing keeps confirmed judgments and the current selected answer', async (t) => {
  const f = await smallReviewWithSixDue(t);
  const original = f.day();
  const completed = original.review?.queue[0];
  assert.ok(completed);
  f.judgeClear(completed);
  const pending = f.day().review?.queue[0];
  assert.ok(pending);
  const answer = { ...f.context(), word: pending, session: 'review' as const };
  f.act({ ...answer, type: 'choose_judgment', judgment: 'clear' });
  const events = f.day().review?.judgmentEvents;
  f.act({
    type: 'set_long_term_plan',
    target: 'daily',
    plan: { ...f.store.snapshot().planning.longTerm, groupSize: 5 },
  });
  const expanded = f.day();
  assert.equal(expanded.id, original.id);
  assert.equal(expanded.reviewWords.length, 5);
  assert.deepEqual(expanded.reviewWords.slice(0, 2), original.reviewWords);
  assert.deepEqual(expanded.review?.queue, expanded.reviewWords.slice(1));
  assert.deepEqual(expanded.review?.judgmentEvents, events);
  assert.equal(f.preview().dueCount, 6);
  f.act({
    type: 'set_long_term_plan',
    target: 'daily',
    plan: { ...f.store.snapshot().planning.longTerm, groupSize: 3 },
  });
  f.reopen();
  assert.equal(f.day().id, original.id);
  assert.deepEqual(f.day().reviewWords, expanded.reviewWords.slice(0, 3));
  assert.deepEqual(f.day().review?.queue, expanded.reviewWords.slice(1, 3));
  assert.deepEqual(f.day().review?.judgmentEvents, events);
  assert.equal(f.preview().dueCount, 6);
  f.act({ ...answer, type: 'advance_judgment' });
  const next = f.day().review?.queue[0];
  assert.ok(next);
  f.judgeClear(next);
  f.finishSpelling('review');
  f.act({ ...f.context(), type: 'complete_review' });
  assert.notEqual(f.day().id, original.id);
  assert.equal(f.day().reviewWords.length, 3);
  for (const deferred of expanded.reviewWords.slice(3)) {
    assert.ok(f.day().reviewWords.some((word) => word.spelling === deferred.spelling));
  }
  assert.equal(f.preview().dueCount, 3);
});

test('lowering the review target below completed judgments still retains those answers', async (t) => {
  const f = await smallReviewWithSixDue(t);
  const setSize = (groupSize: number) =>
    f.act({
      type: 'set_long_term_plan',
      target: 'daily',
      plan: { ...f.store.snapshot().planning.longTerm, groupSize },
    });
  setSize(5);
  const original = f.day();
  assert.equal(original.reviewWords.length, 5);
  const retained = original.reviewWords.slice(0, 3);
  const deferred = original.reviewWords.slice(3);
  for (const word of retained) f.judgeClear(word);
  const events = f.day().review?.judgmentEvents;
  setSize(2);
  assert.equal(f.day().id, original.id);
  assert.deepEqual(f.day().reviewWords, retained);
  assert.equal(f.day().review?.phase, 'spelling');
  assert.deepEqual(new Set(f.day().review?.queue), new Set(retained));
  assert.deepEqual(f.day().review?.judgmentEvents, events);
  assert.equal(f.preview().dueCount, 6);
  f.reopen();
  assert.deepEqual(f.day().review?.judgmentEvents, events);
  f.finishSpelling('review');
  f.act({ ...f.context(), type: 'complete_review' });
  assert.notEqual(f.day().id, original.id);
  assert.deepEqual(f.day().reviewWords, deferred);
  assert.equal(f.preview().dueCount, 3);
});

test('expanding a review puts new first judgments before the queued fuzzy retry', async (t) => {
  const f = await smallReviewWithSixDue(t);
  const original = f.day();
  const [fuzzy, next] = original.reviewWords;
  assert.ok(fuzzy && next);
  const answer = { ...f.context(), word: fuzzy, session: 'review' as const };
  f.act({ ...answer, type: 'choose_judgment', judgment: 'fuzzy' });
  f.act({ ...answer, type: 'advance_judgment' });
  const events = f.day().review?.judgmentEvents;
  assert.deepEqual(f.day().review?.queue, [next, fuzzy]);
  f.act({
    type: 'set_long_term_plan',
    target: 'daily',
    plan: { ...f.store.snapshot().planning.longTerm, groupSize: 4 },
  });
  const expanded = f.day();
  assert.equal(expanded.id, original.id);
  assert.equal(expanded.reviewWords.length, 4);
  assert.deepEqual(expanded.reviewWords.slice(0, 2), original.reviewWords);
  assert.deepEqual(expanded.review?.queue, [...expanded.reviewWords.slice(1), fuzzy]);
  assert.deepEqual(expanded.review?.judgmentEvents, events);
  f.reopen();
  assert.deepEqual(f.day().review, expanded.review);
  for (const word of expanded.reviewWords.slice(1)) f.judgeClear(word);
  assert.deepEqual(f.day().review?.queue, [fuzzy]);
  f.judgeClear(fuzzy);
  f.finishSpelling('review');
});

test('a recorded fuzzy retry takes precedence over applying the larger group immediately', async (t) => {
  const f = await smallReviewWithSixDue(t);
  const original = f.day();
  const [fuzzy, next] = original.reviewWords;
  assert.ok(fuzzy && next);
  const answer = { ...f.context(), word: fuzzy, session: 'review' as const };
  f.act({ ...answer, type: 'choose_judgment', judgment: 'fuzzy' });
  f.act({ ...answer, type: 'advance_judgment' });
  f.judgeClear(next);
  f.act({ ...answer, type: 'choose_judgment', judgment: 'fuzzy' });
  const retry = f.day().review;
  f.act({
    type: 'set_long_term_plan',
    target: 'daily',
    plan: { ...f.store.snapshot().planning.longTerm, groupSize: 4 },
  });
  assert.equal(f.day().id, original.id);
  assert.deepEqual(f.day().reviewWords, original.reviewWords);
  assert.deepEqual(f.day().review, retry);
  f.act({ ...answer, type: 'advance_judgment' });
  f.judgeClear(fuzzy);
  f.finishSpelling('review');
  f.act({ ...f.context(), type: 'complete_review' });
  assert.notEqual(f.day().id, original.id);
  assert.equal(f.day().reviewWords.length, 4);
});

test('a scheduled rest day offers all due reviews, resumes the same judgment queue and ends without new words', async (t) => {
  const f = await fixture(t, 3, 3);
  const weekly = { ...f.store.snapshot().planning.longTerm, weekdays: [2], groupSize: 2 };
  f.begin({ intent: 'learn', deck: words.slice(0, 3) });
  f.prepare();
  f.group();
  f.act({ type: 'set_long_term_plan', target: 'daily', plan: weekly });
  f.setDate('2026-11-18T02:00:00Z');
  f.act({ type: 'set_session_plan', target: 'daily', wordLimit: 4, newWordLimit: 2 });
  const initial = f.preview();
  assert.equal(initial.effective.mode, 'rest');
  assert.equal(initial.dueCount, 3);
  assert.equal(initial.canStartReview, true);
  assert.equal(initial.canStartLearning, false);
  const snapshot = f.store.snapshot();
  assert.throws(() => f.begin({ intent: 'learn' }), rejectsPlanAction);
  assert.deepEqual(f.store.snapshot(), snapshot);

  f.begin({ intent: 'review' });
  const first = f.day().reviewWords[0];
  assert.ok(first);
  f.judgeClear(first);
  const groupId = f.day().id;
  const review = f.day().review;
  f.act({ ...f.context(), type: 'pause', paused: true });
  f.reopen();
  assert.equal(f.preview().canStartReview, true);
  f.begin({ intent: 'review' });
  assert.equal(f.day().id, groupId);
  assert.deepEqual(f.day().review, review);
  const remaining = f.day().reviewWords.slice(1);
  assert.equal(remaining.length, 1);
  for (const word of remaining) f.judgeClear(word);
  f.finishSpelling('review');
  f.act({ ...f.context(), type: 'complete_review' });
  assert.equal(f.preview().dueCount, 1);
  assert.equal(f.day().phase, 'review');
  for (const word of f.day().reviewWords) f.judgeClear(word);
  f.finishSpelling('review');
  f.act({ ...f.context(), type: 'complete_review' });
  assert.equal(f.day().phase, 'finished');
  assert.deepEqual(miniPreparationWords(f.day()), []);
  const done = f.preview();
  assert.equal(done.canStartReview, false);
  assert.equal(done.canStartLearning, false);
  assert.equal(done.canStartExtraGroup, true);
  assert.equal(done.completedNewCount, 0);
  assert.deepEqual(f.store.snapshot().planning.longTerm, weekly);
  assert.deepEqual(f.store.snapshot().planning.dailyOverrides, []);
  assert.deepEqual(
    f.store.snapshot().planning.nextSessionOverride,
    snapshot.planning.nextSessionOverride,
  );
  const after = f.store.snapshot();
  assert.throws(() => f.begin({ intent: 'review' }), rejectsPlanAction);
  assert.deepEqual(f.store.snapshot(), after);
});

test('a rest-day extra click grants one group, survives a same-day resume and expires at local midnight', async (t) => {
  const f = await fixture(t, 8, 2);
  const weekly = { ...f.store.snapshot().planning.longTerm, weekdays: [1] };
  f.act({ type: 'set_long_term_plan', target: 'daily', plan: weekly });
  const { date, extraGroupWordCount, canStartReview } = f.preview();
  assert.equal(canStartReview, false);
  assert.equal(extraGroupWordCount, 2);
  const initial = f.store.snapshot();
  assert.throws(() => f.begin({ intent: 'review' }), rejectsPlanAction);
  assert.throws(() => f.begin({ intent: 'learn' }), rejectsPlanAction);
  assert.deepEqual(f.store.snapshot(), initial);
  const request = miniCommandSchema.parse({
    requestId: randomUUID(),
    expectedRevision: initial.revision,
    action: {
      type: 'begin',
      target: 'daily',
      deck: words,
      timezone,
      flowVersion: 'sliding-window-v2',
      intent: 'learn',
      extraGroupForDate: date,
    },
  });
  const started = f.store.command(request);
  assert.deepEqual(f.store.command(request), started);
  assert.equal(f.day().flow?.groupTarget, 2);
  assert.equal(f.preview().canStartExtraGroup, false);
  f.prepare();
  f.memory();
  const visit = f.visit();
  const dayId = f.day().id;
  f.act({ ...f.context(), type: 'pause', paused: true });
  f.reopen();
  const paused = f.store.snapshot();
  assert.equal(f.preview().canStartLearning, true);
  assert.throws(() => f.begin({ intent: 'review' }), rejectsPlanAction);
  assert.deepEqual(f.store.snapshot(), paused);
  f.begin({ intent: 'learn' });
  assert.equal(f.day().id, dayId);
  assert.deepEqual(f.visit(), visit);
  f.group();
  assert.equal(f.preview().completedNewCount, 2);
  assert.equal(f.preview().canStartLearning, false);
  assert.equal(f.preview().canStartExtraGroup, true);
  assert.throws(() => f.begin({ intent: 'learn' }), rejectsPlanAction);
  f.begin({ intent: 'learn', extraGroupForDate: date });
  assert.equal(f.day().flow?.groupTarget, 2);
  f.prepare();
  f.memory();
  f.setDate('2026-11-17T16:00:00Z');
  f.reopen();
  const tomorrow = f.preview();
  assert.equal(tomorrow.date, '2026-11-18');
  assert.equal(tomorrow.canStartLearning, false);
  assert.equal(tomorrow.activeExtraGroupWordCount, undefined);
  assert.equal(tomorrow.canStartReview, true);
  assert.equal(tomorrow.dueCount, 2);
  assert.throws(() => f.begin({ intent: 'learn', extraGroupForDate: date }), rejectsPlanAction);
  assert.throws(() => f.begin({ intent: 'learn' }), rejectsPlanAction);
  f.begin({ intent: 'review' });
  assert.notEqual(f.day().id, dayId);
  assert.deepEqual(f.store.snapshot().planning.longTerm, weekly);
  assert.deepEqual(f.store.snapshot().planning.dailyOverrides, []);
});

test('explicit rest-day extra study finishes outstanding reviews before its single new group', async (t) => {
  const f = await fixture(t, 6, 2);
  f.begin({ deck: words.slice(0, 2) });
  f.prepare();
  f.group();
  f.act({
    target: 'daily',
    type: 'set_long_term_plan',
    plan: { ...f.store.snapshot().planning.longTerm, weekdays: [2], groupSize: 1 },
  });
  f.setDate('2026-11-18T02:00:00Z');
  const { date } = f.preview();
  f.act({
    target: 'daily',
    type: 'set_today_plan',
    date,
    timezone,
    mode: 'reviewOnly',
    wordLimit: 1,
    newWordLimit: 0,
  });
  assert.equal(f.preview().canStartReview, true);
  assert.equal(f.preview().canStartLearning, false);
  assert.equal(f.preview().canStartExtraGroup, false);
  assert.throws(() => f.begin({ intent: 'learn', extraGroupForDate: date }), rejectsPlanAction);
  f.act({ target: 'daily', type: 'clear_today_plan', date, timezone });
  assert.equal(f.preview().canStartExtraGroup, true);
  f.begin({ intent: 'learn', extraGroupForDate: date });
  assert.equal(f.day().phase, 'review');
  for (const count of [2, 1]) {
    assert.equal(f.preview().dueCount, count);
    assert.equal(f.preview().activeExtraGroupWordCount, 1);
    assert.equal(f.preview().extraGroupWordCount, 0);
    assert.equal(f.day().reviewWords.length, 1);
    const word = f.day().reviewWords[0];
    assert.ok(word);
    f.judgeClear(word);
    f.finishSpelling('review');
    f.act({ ...f.context(), type: 'complete_review' });
  }
  assert.equal(f.preview().dueCount, 0);
  assert.equal(f.day().phase, 'learning');
  assert.equal(f.day().flow?.groupTarget, 1);
  f.prepare();
  f.group();
  assert.equal(f.preview().completedNewCount, 1);
  assert.ok(f.day().paused || f.day().phase === 'finished');
  assert.equal(f.preview().canStartLearning, false);
  assert.equal(f.preview().canStartExtraGroup, true);
});

for (const finalIntent of ['review', 'learn'] as const) {
  test(`switching home entry during review preserves the current judgment and honors the final ${finalIntent} selection`, async (t) => {
    const f = await fixture(t, 2, 2);
    f.begin();
    f.prepare();
    f.group();
    f.setDate('2026-11-18T02:00:00Z');
    assert.equal(f.preview().canStartLearning, true);
    f.begin({ intent: finalIntent === 'review' ? 'learn' : 'review' });
    const first = f.day().reviewWords[0];
    const second = f.day().reviewWords[1];
    assert.ok(first && second);
    f.judgeClear(first);
    const original = f.day().review;
    f.begin({ intent: finalIntent });
    f.reopen();
    assert.deepEqual(f.day().review, original);
    f.judgeClear(second);
    f.finishSpelling('review');
    f.act({ ...f.context(), type: 'complete_review' });
    assert.equal(f.preview().dueCount, 0);
    assert.equal(f.preview().completedNewCount, 0);
    if (finalIntent === 'learn') {
      assert.equal(f.day().phase, 'learning');
      assert.equal(f.day().paused, false);
    } else {
      assert.ok(f.day().paused || f.day().phase === 'finished');
      assert.equal(f.preview().canStartLearning, true);
      f.begin({ intent: 'learn' });
      assert.equal(f.day().phase, 'learning');
    }
    assert.equal(f.day().flow?.groupTarget, 2);
    assert.ok(f.visit());
  });
}

test('fourth-day review includes new completions and genuinely helped words without returning every cohort', async (t) => {
  const f = await fixture(t, 2, 2);
  const cohorts: string[][] = [];
  for (const dayOfMonth of [17, 18, 19]) {
    f.setDate(`2026-11-${dayOfMonth}T08:00:00Z`);
    f.begin();
    while (f.day().phase === 'review') {
      for (const word of f.day().reviewWords) {
        const ctx = { ...f.context(), word, session: 'review' as const };
        f.act({ ...ctx, type: 'record_card_view' });
        f.act({
          ...ctx,
          type: 'record_exposure',
          source: 'audio',
          kind: 'potentialHelp',
          audioKind: 'word',
          focusIds: [],
        });
        if (word.spelling === cohorts[1]?.[0]) {
          f.act({
            ...ctx,
            type: 'record_exposure',
            source: 'chat',
            kind: 'potentialHelp',
            focusIds: [],
          });
        }
        f.act({ ...ctx, type: 'choose_judgment', judgment: 'clear' });
        f.act({ ...ctx, type: 'advance_judgment' });
      }
      f.finishSpelling('review');
      f.act({ ...f.context(), type: 'complete_review' });
    }
    f.prepare();
    f.group();
    const completed = f.day().flow?.completed.map((item) => item.word.spelling);
    assert.equal(completed?.length, 2);
    cohorts.push(completed ?? []);
  }
  f.setDate('2026-11-20T12:00:00Z');
  f.reopen();
  const snapshot = f.store.snapshot();
  const due = snapshot.scheduling.flow.cards
    .filter((card) => card.dueAt <= swiftTime(new Date('2026-11-20T12:00:00Z')))
    .map((card) => card.word.spelling);
  assert.equal(snapshot.scheduling.flow.cards.length, 6);
  assert.equal(f.preview().dueCount, due.length);
  const [helped, unaided] = cohorts[1] ?? [];
  assert.ok(helped && unaided);
  assert.ok(due.includes(helped));
  assert.ok(!due.includes(unaided));
  assert.ok(
    cohorts[2]?.every((word) => due.includes(word)),
    'new words get their first review the next day',
  );
});

test('choosing to rest again between spelling and review completion revokes the temporary session', async (t) => {
  const f = await fixture(t, 3, 3);
  f.begin();
  f.prepare();
  f.group();
  f.setDate('2026-11-18T02:00:00Z');
  const rest = () =>
    f.act({
      type: 'set_today_plan',
      target: 'daily',
      date: f.preview().date,
      timezone,
      mode: 'rest',
      wordLimit: 3,
      newWordLimit: 2,
      dailyNewGoal: 2,
      groupSize: 1,
    });
  rest();
  f.begin({ overrideRest: true });
  const mixed = f.day().id;
  for (let i = 0; i < 2; i++) {
    const word = f.day().review?.queue[0];
    assert.ok(word);
    f.act({ ...f.context(), type: 'choose_judgment', session: 'review', word, judgment: 'clear' });
    f.act({ ...f.context(), type: 'advance_judgment', session: 'review', word });
    f.finishSpelling('review');
    if (i === 1) rest();
    f.act({ ...f.context(), type: 'complete_review' });
  }
  assert.equal(f.preview().dueCount, 1);
  assert.equal(f.preview().canContinue, false);
  assert.equal(
    f.store.snapshot().planning.sessions.some((session) => session.endedAt === undefined),
    false,
  );
  assert.equal(
    f.store.snapshot().ledger.days.find((day) => day.id === mixed)?.learningWords.length,
    0,
  );
});
test('an old full-day review is split on reopen while pending judgments, spelling evidence and prepared material keep their identity', async (t) => {
  const f = await fixture(t, 7, 7);
  f.begin();
  f.prepare();
  f.group();
  f.setDate('2026-11-18T02:00:00Z');
  f.begin();
  const original = f.day();
  const [first, second] = original.reviewWords;
  assert.ok(first && second);
  f.act({
    ...f.context(),
    session: 'review',
    type: 'choose_judgment',
    word: first,
    judgment: 'fuzzy',
  });
  f.act({ ...f.context(), session: 'review', type: 'advance_judgment', word: first });
  f.act({
    ...f.context(),
    session: 'review',
    type: 'choose_judgment',
    word: second,
    judgment: 'clear',
  });
  const pending = f.day().review?.judgmentEvents;
  f.reopen(3);
  assert.equal(f.day().id, original.id);
  assert.equal(f.day().reviewWords.length, 3);
  assert.deepEqual(f.day().review?.queue[0], second);
  assert.deepEqual(f.day().review?.judgmentEvents, pending);
  const groups = f.store
    .snapshot()
    .ledger.days.filter((day) => day.flow?.targetDate === '2026-11-18');
  assert.deepEqual(
    groups.map((g) => g.reviewWords.length),
    [3, 3, 1],
  );
  assert.deepEqual(
    groups.flatMap((g) => g.reviewWords),
    original.reviewWords,
  );
  assert.deepEqual(
    groups.flatMap((g) => g.reviewSteps),
    original.reviewSteps,
  );
  const material = (days: typeof groups) =>
    days.flatMap((g) => g.sentences).sort((a, b) => a.word.spelling.localeCompare(b.word.spelling));
  assert.deepEqual(material(groups), material([original]));
  const state = f.store.snapshot();
  f.reopen();
  assert.deepEqual(f.store.snapshot(), state);
  assert.equal(f.preview().dueCount, 7);
  f.act({ ...f.context(), session: 'review', type: 'advance_judgment', word: second });
  while (f.day().review?.phase === 'judgment') {
    const word = f.day().review?.queue[0];
    assert.ok(word);
    f.act({ ...f.context(), session: 'review', type: 'choose_judgment', word, judgment: 'clear' });
    f.act({ ...f.context(), session: 'review', type: 'advance_judgment', word });
  }
  f.finishSpelling('review');
  f.act({ ...f.context(), type: 'complete_review' });
  assert.equal(f.day().id, groups[1]?.id);
  assert.deepEqual(f.day().reviewWords, original.reviewWords.slice(3, 6));
  assert.equal(f.preview().dueCount, 4);
});
test('finishing a mixed next-day review opens its own new-word window without another begin', async (t) => {
  const f = await fixture(t, 1, 1);
  f.begin({ deck: words.slice(0, 1) });
  f.prepare();
  f.group();
  assert.equal(f.day().phase, 'finished');
  f.setDate('2026-11-18T02:00:00Z');
  f.begin();
  const review = f.day();
  const word = review.review?.queue[0];
  assert.ok(word);
  assert.equal(review.phase, 'review');
  assert.ok(review.writingRequired !== false);
  f.act({ ...f.context(), type: 'choose_judgment', session: 'review', word, judgment: 'clear' });
  f.act({ ...f.context(), type: 'advance_judgment', session: 'review', word });
  f.finishSpelling('review');
  const sessionId = f.store.snapshot().planning.sessions.at(-1)?.id;
  f.act({ ...f.context(), type: 'complete_review' });
  f.reopen();
  assert.equal(f.preview().dueCount, 0);
  assert.equal(f.day().id, review.id);
  assert.equal(f.day().phase, 'learning');
  assert.equal(f.day().paused, false);
  assert.equal(f.store.snapshot().planning.sessions.at(-1)?.id, sessionId);
  assert.notEqual(f.visit().word.spelling, word.spelling);
  assert.equal(f.preview().completedNewCount, 0);
});

test('after local midnight only confirmed translations become reviews, unfinished senses restart and can later be reviewed', async (t) => {
  const f = await fixture(t, 2, 2);
  const deck = words.slice(0, 2);
  f.begin({ deck });
  f.prepare();
  f.finishMemory();
  f.finishSpelling();
  f.startWriting();
  f.translate();
  const task = currentTranslation(f.day());
  assert.ok(task);
  f.act({
    ...f.context(),
    type: 'submit_translation',
    taskId: task.id,
    answer: '保存但还未确认的原答',
  });
  const old = f.day();
  const done = old.flow?.completed[0]?.word;
  assert.ok(done);
  const pending = task.sentence.word;
  f.reopen();
  f.begin({ deck });
  assert.equal(f.day().id, old.id);
  assert.deepEqual(f.day().translation, old.translation);
  f.setDate('2026-11-17T16:00:00Z');
  const before = f.store.snapshot();
  assert.equal(f.preview(deck).dueCount, 1);
  assert.equal(f.preview(deck).newCount, 1);
  assert.equal(f.preview(deck).pendingDayId, null);
  assert.deepEqual(f.store.snapshot(), before);
  const planConflict = (error: unknown) =>
    error instanceof LearningError && error.code === 'MINI_PLAN_CONFLICT';
  assert.throws(
    () => f.act({ ...f.context(), type: 'advance_translation', taskId: task.id }),
    planConflict,
  );
  assert.throws(() => f.begin({ dayId: old.id, deck }), planConflict);
  f.act({
    target: 'daily',
    type: 'set_today_plan',
    date: '2026-11-18',
    timezone,
    mode: 'normal',
    wordLimit: 10,
    newWordLimit: 5,
  });
  assert.equal(f.day().flow?.targetDate, '2026-11-17');
  f.begin({ deck: [pending] });
  assert.deepEqual(f.day().reviewWords, [done]);
  assert.deepEqual(f.day().flow?.candidates, [pending]);
  assert.equal(f.day().learningWords.length, 0);
  const archived = f.store.snapshot().ledger.days.find((day) => day.id === old.id);
  assert.ok(archived?.archivedAt);
  assert.deepEqual(archived.translation, old.translation);
  assert.deepEqual(archived.learning, old.learning);
  assert.deepEqual(archived.flow, old.flow);
  f.act({
    ...f.context(),
    session: 'review',
    word: done,
    type: 'choose_judgment',
    judgment: 'clear',
  });
  f.act({ ...f.context(), session: 'review', word: done, type: 'advance_judgment' });
  f.finishSpelling('review');
  f.act({ ...f.context(), type: 'complete_review' });
  assert.deepEqual(f.visit().word, pending);
  assert.equal(f.visit().stage, 0);
  assert.deepEqual(
    f.day().sentences.find((item) => item.word.spelling === pending.spelling),
    old.sentences.find((item) => item.word.spelling === pending.spelling),
  );
  f.group();
  assert.equal(f.preview([pending]).completedNewCount, 1);
  f.setDate('2026-11-18T16:00:00Z');
  f.reopen();
  f.begin({ deck: [pending] });
  assert.ok(f.day().reviewWords.some((word) => word.spelling === pending.spelling));
});

test('a queued pre-midnight answer keeps its occurrence date and never resumes the former window', async (t) => {
  const f = await fixture(t, 1, 1);
  const deck = words.slice(0, 1);
  f.begin({ deck });
  f.prepare();
  const oldId = f.day().id;
  const visit = f.visit();
  const occurredAt = swiftTime(new Date('2026-11-17T15:59:59Z'));
  const pending = miniCommandSchema.parse({
    requestId: randomUUID(),
    expectedRevision: f.store.snapshot().revision,
    occurredAt,
    action: {
      ...f.context(),
      type: 'window_advance',
      session: 'learning',
      word: visit.word,
      visitId: visit.id,
      remembered: true,
    },
  });
  f.setDate('2026-11-17T16:00:01Z');
  const receipt = f.store.command(pending);
  assert.equal(f.day().flow?.window.events.at(-1)?.confirmedAt, occurredAt);
  assert.equal(f.day().flow?.targetDate, '2026-11-17');
  assert.equal(f.preview(deck).pendingDayId, null);
  assert.deepEqual(f.store.command(pending), receipt);
  f.begin({ deck });
  assert.notEqual(f.day().id, oldId);
  assert.equal(f.visit().stage, 0);
  const onToday = f.store.snapshot();
  assert.deepEqual(f.store.command(pending), onToday);
});

test('a changed book releases last night’s active card without enrolling it in today’s new words or reviews', async (t) => {
  const f = await fixture(t, 3, 3);
  f.begin({ deck: words.slice(0, 3) });
  f.prepare();
  f.memory();
  const old = f.day();
  assert.equal(old.flow?.window.events.length, 1);
  const freshDeck = words.slice(6, 7);
  f.setDate('2026-11-17T16:00:00Z');
  const plan = f.preview(freshDeck);
  assert.equal(plan.dueCount, 0);
  assert.equal(plan.newCount, 1);
  assert.deepEqual(plan.pendingGroups, []);
  f.begin({ deck: freshDeck });
  assert.deepEqual(f.day().flow?.candidates, freshDeck);
  assert.deepEqual(f.day().flow?.window.events, []);
  assert.equal(f.visit().stage, 0);
  assert.deepEqual(
    f.store.snapshot().ledger.days.find((day) => day.id === old.id)?.flow?.window,
    old.flow?.window,
  );
});

test('v2 lowering today goal and group preserves a pending chosen card until its real next action', async (t) => {
  const f = await fixture(t, 4, 4);
  f.begin();
  f.prepare();
  for (let i = 0; i < 100 && f.day().flow?.groupWords.length === 0; i++) f.memory();
  while (f.visit().stage === 0) f.memory();
  const current = f.visit();
  const ctx = {
    ...f.context(),
    session: 'learning' as const,
    word: current.word,
    visitId: current.id,
  };
  f.act({ ...ctx, type: 'window_choose', remembered: false, draft: '未确认的原始草稿' });
  const chosen = structuredClone(f.visit());
  f.act({
    type: 'set_today_plan',
    target: 'daily',
    date: '2026-11-17',
    timezone,
    mode: 'normal',
    wordLimit: 1,
    newWordLimit: 1,

    dailyNewGoal: 1,
    groupSize: 1,
  });
  assert.deepEqual(f.visit(), chosen);
  assert.equal(f.day().learning, undefined);
  assert.equal(f.preview().completedNewCount, 0);
  f.reopen();
  assert.deepEqual(f.visit(), chosen);
  f.act({ ...ctx, type: 'window_advance' });
  assert.equal(f.day().flow?.dailyNewGoal, 1);
  assert.equal(f.day().flow?.groupSize, 1);
  assert.equal(f.day().learning?.words.length, 1);
  assert.ok(
    f
      .day()
      .flow?.window.members.some(
        (member) => member.word.spelling === current.word.spelling && member.stage === 0,
      ),
  );
  const event = f.day().flow?.window.events.at(-1);
  assert.equal(event?.draft, chosen.draft);
  assert.equal(event?.remembered, false);
  f.finishSpelling();
  f.startWriting();
  f.translate();
  assert.equal(f.preview().completedNewCount, 1);
  assert.equal(f.day().paused, true);
});

test('v2 same-clock help uses judgment provenance so post-selection audio never changes the saved initial recall', async (t) => {
  for (const beforeChoice of [true, false])
    await t.test(
      beforeChoice ? 'chat before choice prevents Good' : 'audio after choice preserves Good',
      async (t) => {
        const f = await fixture(t, 1, 1);
        f.begin();
        f.prepare();
        f.group();
        f.setDate('2026-11-18T02:00:00Z');
        f.begin();
        const word = f.day().review?.queue[0];
        assert.ok(word);
        const ctx = { ...f.context(), session: 'review' as const, word };
        const expose = () =>
          f.act(
            {
              ...ctx,
              type: 'record_exposure',
              kind: 'potentialHelp',
              source: beforeChoice ? 'chat' : 'audio',
              focusIds: [],
            },
            false,
          );
        if (beforeChoice) expose();
        f.act({ ...ctx, type: 'choose_judgment', judgment: 'clear' }, false);
        if (!beforeChoice) expose();
        const exposure = f.store.snapshot().teaching.exposures.at(-1);
        const first = f.day().review?.judgmentEvents[0];
        assert.equal(exposure?.at, first?.selectedAt);
        assert.equal(exposure?.beforeJudgmentCount, beforeChoice ? 0 : 1);
        f.act({ ...ctx, type: 'advance_judgment', markWrong: false });
        f.finishSpelling('review');
        f.act({ ...f.context(), type: 'complete_review' });
        const rating = f.store
          .snapshot()
          .scheduling.flow.events.find(
            (event) =>
              event.kind === 'review' &&
              event.sourceId === ctx.dayId &&
              event.evidence === 'self_report',
          );
        assert.ok(rating);
        assert.equal(rating.meaning, beforeChoice ? null : 'Good');
        assert.equal(rating.nextDay, beforeChoice);
      },
    );
});

test('an English review question exposes the spelling while a revealed or consulted answer still disqualifies meaning recall', async (t) => {
  for (const scenario of ['plain', 'fuzzy', 'forgotten', 'sentence audio', 'undo'] as const)
    await t.test(scenario, async (t) => {
      const f = await fixture(t, 1, 1);
      f.begin();
      f.prepare();
      f.group();
      f.setDate('2026-11-18T02:00:00Z');
      f.begin();
      const word = f.day().review?.queue[0];
      assert.ok(word);
      const ctx = { ...f.context(), session: 'review' as const, word };
      const view = () => f.act({ ...ctx, type: 'record_card_view' }, false);
      view();
      const prompt = f.store.snapshot().teaching.exposures.at(-1);
      assert.equal(prompt?.reviewPrompt, true);
      assert.equal(prompt.beforeJudgmentCount, 0);
      if (scenario === 'sentence audio')
        f.act(
          {
            ...ctx,
            type: 'record_exposure',
            kind: 'potentialHelp',
            source: 'audio',
            audioKind: 'sentence',
            focusIds: [],
          },
          false,
        );
      if (scenario === 'undo') {
        f.act({ ...ctx, type: 'choose_judgment', judgment: 'forgotten' }, false);
        view();
        const revealed = f.store.snapshot().teaching.exposures.at(-1);
        assert.equal(revealed?.reviewPrompt, undefined);
        assert.equal(revealed?.beforeJudgmentCount, 1);
        f.act({ ...ctx, type: 'clear_judgment' }, false);
      }
      const judgment = scenario === 'fuzzy' || scenario === 'forgotten' ? scenario : 'clear';
      f.act({ ...ctx, type: 'choose_judgment', judgment }, false);
      view();
      f.act({ ...ctx, type: 'advance_judgment' });
      if (judgment !== 'clear') {
        f.act({ ...ctx, type: 'choose_judgment', judgment: 'clear' });
        f.act({ ...ctx, type: 'advance_judgment' });
      }
      f.finishSpelling('review');
      f.act({ ...f.context(), type: 'complete_review' });
      const results = f.store
        .snapshot()
        .scheduling.flow.events.filter(
          (event) => event.kind === 'review' && event.sourceId === ctx.dayId,
        );
      const supported = scenario === 'undo' || scenario === 'sentence audio';
      assert.equal(
        results[0]?.meaning,
        supported ? null : judgment === 'clear' ? 'Good' : judgment === 'fuzzy' ? 'Hard' : 'Again',
      );
      assert.equal(results[0]?.nextDay, supported);
      assert.equal(results[1]?.spelling, null);
      assert.equal(results[1]?.nextDay, supported);
      assert.ok(f.day().review?.spellingAttempts[0]?.lastPotentialHelpAt);
    });
});

test('repair of a proved old prompt preserves raw evidence, original dates and audit history and is idempotent', async (t) => {
  const f = await fixture(t, 1, 1);
  f.begin();
  f.prepare();
  f.group();
  f.setDate('2026-11-18T02:00:00Z');
  f.begin();
  const word = f.day().review?.queue[0];
  assert.ok(word);
  const ctx = { ...f.context(), session: 'review' as const, word };
  f.act({ ...ctx, type: 'record_card_view' });
  f.act({ ...ctx, type: 'choose_judgment', judgment: 'clear' });
  f.act({ ...ctx, type: 'advance_judgment' });
  f.finishSpelling('review');
  const baseline = f.store.snapshot().scheduling.flow;
  f.act({ ...f.context(), type: 'complete_review' });
  const corrected = f.store.snapshot();
  const state = structuredClone(corrected);
  state.scheduling.flow = baseline;
  const oldView = state.teaching.exposures.find((item) => item.reviewPrompt);
  assert.ok(oldView);
  delete oldView.reviewPrompt;
  delete oldView.beforeJudgmentCount;
  const at = swiftTime(new Date('2026-11-21T01:00:00Z'));
  observeMiniFlowScheduling(state, at - 86400);
  assert.equal(state.scheduling.flow.events.at(-2)?.meaning, null);
  assert.equal(state.scheduling.flow.events.at(-1)?.nextDay, true);
  const oldEvents = structuredClone(
    state.scheduling.flow.events.filter((item) => item.kind === 'review'),
  );
  const history = structuredClone(state.scheduling.flow.changes);
  const before = structuredClone(state.scheduling.flow.cards[0]);
  assert.equal(repairMiniReviewPromptSchedules(state, at), false);
  oldView.reviewPrompt = true;
  assert.equal(repairMiniReviewPromptSchedules(state, at), true);
  assert.deepEqual(state.ledger, corrected.ledger);
  assert.deepEqual(state.scheduling.flow.cards, corrected.scheduling.flow.cards);
  assert.deepEqual(state.scheduling.flow.changes.slice(0, -1), history);
  const audit = state.scheduling.flow.changes.at(-1);
  assert.deepEqual(audit?.replacedReviewEvents, oldEvents);
  assert.deepEqual(audit?.before, before);
  for (const prior of oldEvents) {
    const event = state.scheduling.flow.events.find((item) => item.id === prior.id);
    assert.equal(event?.occurredAt, prior.occurredAt);
    assert.equal(event?.recordedAt, prior.recordedAt);
    assert.deepEqual(event?.load, prior.load);
  }
  const saved = structuredClone(state);
  assert.equal(repairMiniReviewPromptSchedules(state, at + 3600), false);
  assert.deepEqual(state, saved);
  validateMiniFlowScheduling(state);
});

test('v2 an unsettled review stays due across midnight without inventing a completion or losing evidence', async (t) => {
  const f = await fixture(t, 1, 1);
  const word = words[0];
  assert.ok(word);
  f.begin({ deck: [word] });
  f.prepare();
  f.group();
  assert.equal(f.day().phase, 'finished');
  f.setDate('2026-11-18T02:00:00Z');
  f.begin();
  assert.equal(f.day().writingRequired, undefined);
  const ctx = { ...f.context(), session: 'review' as const, word };
  f.act({ ...ctx, type: 'record_exposure', kind: 'potentialHelp', source: 'chat', focusIds: [] });
  f.act({ ...ctx, type: 'choose_judgment', judgment: 'clear' });
  f.act({ ...ctx, type: 'advance_judgment', markWrong: false });
  f.finishSpelling('review');
  f.setDate('2026-11-19T02:00:00Z');
  const oldDay = f.day();
  assert.throws(
    () => f.act({ ...f.context(), type: 'complete_review' }),
    (error) => error instanceof LearningError && error.code === 'MINI_PLAN_CONFLICT',
  );
  assert.equal(f.preview().dueCount, 1);
  assert.equal(f.preview().pendingDayId, null);
  f.begin();
  assert.notEqual(f.day().id, oldDay.id);
  assert.equal(f.day().phase, 'review');
  assert.deepEqual(f.day().review?.judgmentEvents, []);
  const archived = f.store.snapshot().ledger.days.find((day) => day.id === oldDay.id);
  assert.deepEqual(archived?.review?.spellingAttempts, oldDay.review?.spellingAttempts);
  assert.equal(archived?.reviewFinishedAt, undefined);
  assert.equal(
    f.store.snapshot().scheduling.flow.events.filter((event) => event.kind === 'review').length,
    0,
  );
  assert.equal(
    f.day().reviewWords.some((item) => item.spelling === word.spelling),
    true,
  );
});

test('the last v2 review judgment assigns a reproducible next prompt from its durable command identity', async (t) => {
  for (const judgment of ['clear', 'forgotten'] as const) {
    await t.test(judgment, async (t) => {
      const deck = words.slice(0, 3);
      const f = await fixture(t, 3, 3);
      f.begin({ deck });
      f.prepare();
      f.group();
      f.setDate('2026-11-18T02:00:00Z');
      f.begin({ deck });
      const requestId = '00000001-1234-4234-8234-123456789abc';
      let lastCommand: z.infer<typeof miniCommandSchema> | undefined;
      for (let i = 0; i < 10; i++) {
        const session = f.day().review;
        assert.ok(session && session.phase === 'judgment');
        const word = session.queue[0];
        assert.ok(word);
        const context = { ...f.context(), session: 'review' as const, word };
        f.act({ ...context, type: 'choose_judgment', judgment });
        const selected = f.day().review;
        assert.ok(selected);
        const encounters = selected.judgmentEvents.filter(
          (event) => event.word.spelling === word.spelling,
        ).length;
        if (selected.queue.length === 1 && (judgment === 'clear' || encounters === 3)) {
          lastCommand = miniCommandSchema.parse({
            requestId,
            expectedRevision: f.store.snapshot().revision,
            action: { ...context, type: 'advance_judgment' },
          });
          f.store.command(lastCommand);
          break;
        }
        f.act({ ...context, type: 'advance_judgment' });
      }
      assert.ok(lastCommand);
      const session = f.day().review;
      assert.ok(session);
      if (judgment === 'clear') {
        assert.equal(session.phase, 'spelling');
        assert.deepEqual(session.queue, [deck[2], deck[0], deck[1]]);
        assert.deepEqual(session.spellingRounds, [{ round: 1, order: [2, 0, 1] }]);
      } else {
        assert.equal(session.phase, 'judgment');
        assert.deepEqual(session.queue, []);
        assert.deepEqual(session.relearningWords, deck);
        assert.equal(session.relearning?.visit?.id, requestId);
        assert.deepEqual(session.relearning?.visit?.word, deck[0]);
        assert.equal(session.relearning?.visit?.stage, 0);
      }
      const saved = f.store.snapshot();
      assert.deepEqual(
        f.store.command(lastCommand),
        saved,
        'A retried click keeps its first assigned prompt',
      );
      f.reopen();
      assert.deepEqual(
        f.store.snapshot(),
        saved,
        'Historical replay uses the saved round and visit identities',
      );
    });
  }
});

test('a v2 spelling retry round uses the durable identity of either explicit or automatic advancement', async (t) => {
  for (const automatic of [false, true]) {
    await t.test(automatic ? 'correct answer advances' : 'explicit next', async (t) => {
      const f = await fixture(t, 3, 3);
      f.begin({ deck: words.slice(0, 3) });
      f.prepare();
      f.finishMemory();
      const initialOrder = f.day().learning?.queue;
      assert.ok(initialOrder && initialOrder.length === 3);
      const requestId = '00000001-1234-4234-8234-123456789abc';
      let lastCommand: z.infer<typeof miniCommandSchema> | undefined;
      for (const [index, word] of initialOrder.entries()) {
        const context = { ...f.context(), session: 'learning' as const, word };
        f.act({ ...context, type: 'submit_spelling', answer: 'wrong-first-answer' });
        if (!automatic) f.act({ ...context, type: 'submit_spelling', answer: word.spelling });
        const action: Action = automatic
          ? {
              ...context,
              type: 'submit_spelling',
              answer: word.spelling,
              advanceAfterCorrect: true,
            }
          : { ...context, type: 'advance_spelling' };
        if (index === initialOrder.length - 1) {
          lastCommand = miniCommandSchema.parse({
            requestId,
            expectedRevision: f.store.snapshot().revision,
            action,
          });
          f.store.command(lastCommand);
        } else f.act(action);
      }
      const session = f.day().learning;
      assert.ok(session && lastCommand);
      assert.equal(session.phase, 'spelling');
      assert.equal(session.spellingState, 'awaitingFirst');
      assert.equal(session.spellingAttempts.length, 6);
      assert.deepEqual(session.queue, [initialOrder[2], initialOrder[0], initialOrder[1]]);
      assert.deepEqual(session.spellingRounds?.at(-1), { round: 2, order: [2, 0, 1] });
      const saved = f.store.snapshot();
      assert.deepEqual(f.store.command(lastCommand), saved);
      f.reopen();
      assert.deepEqual(f.store.snapshot(), saved);
    });
  }
});

test('v2 cannot bypass the final review confirmation after spelling has finished', async (t) => {
  const f = await fixture(t, 1, 1);
  f.begin();
  f.prepare();
  f.group();
  f.setDate('2026-11-18T02:00:00Z');
  f.begin();
  const reviewId = f.day().id;
  const word = f.day().review?.queue[0];
  assert.ok(word);
  f.act({ ...f.context(), type: 'choose_judgment', session: 'review', word, judgment: 'clear' });
  f.act({ ...f.context(), type: 'advance_judgment', session: 'review', word });
  f.finishSpelling('review');
  assert.equal(f.day().reviewFinishedAt, undefined);
  assert.equal(f.preview().dueCount, 1);
  f.begin({ newGroup: true });
  assert.equal(f.day().id, reviewId);
  assert.equal(f.day().phase, 'review');
  f.act({ ...f.context(), type: 'complete_review' });
  assert.equal(f.preview().dueCount, 0);
});

test('home progress counts confirmed word senses across books, independently of level, order and today’s goal', async (t) => {
  const f = await fixture(t, 2, 2);
  f.begin();
  f.prepare();
  f.finishMemory();
  f.finishSpelling();
  f.startWriting();
  const [first, second] = miniWritingWords(f.day());
  assert.ok(first && second);
  const duplicate = { ...first, spelling: first.spelling.toUpperCase(), phonetic: 'alternate' };
  const otherSense = { ...first, meaning: '另一词义' };
  const outside = { spelling: 'outside', meaning: '书中未学词', phonetic: '' };
  const vocabulary = new MiniVocabularyStore(':memory:');
  const token = 'v'.repeat(64);
  const app = buildApp({ mini: { store: f.store, vocabulary, token } });
  t.after(() => app.close());
  function addBook(id: string, entries: MiniWord[]) {
    const roles = ['wordlist', 'dictionary'] as const;
    const book: MiniVocabularyImport = {
      id,
      name: id,
      activate: true,
      requestId: randomUUID(),
      expectedRevision: vocabulary.snapshot().revision,
      sources: roles.map((role) => ({
        id: role,
        title: role,
        url: 'https://example.org/words',
        version: '1',
        sha256: 'a'.repeat(64),
        license: 'Test',
        role,
      })),
      entries: entries.map((word, rank) => ({
        id: 'entry-' + rank,
        word,
        level: rank === 0 ? 'A1' : 'B2',
        rank,
        partOfSpeech: '',
        sourceEntry: word.spelling,
      })),
    };
    vocabulary.import(book);
  }
  function select(deckId: string | null, order: 'random' | 'source' = 'source') {
    vocabulary.activate({
      requestId: randomUUID(),
      expectedRevision: vocabulary.snapshot().revision,
      deckId,
      order,
    });
  }
  async function progress(deck = vocabulary.snapshot().activeWords) {
    const revision = f.store.snapshot().revision;
    const reply = await app.inject({
      method: 'POST',
      url: '/api/mini/plan-preview',
      headers: { authorization: 'Bearer ' + token },
      payload: { deck, timezone },
    });
    assert.equal(reply.statusCode, 200);
    const snapshot = miniPlanPreviewSchema.parse(reply.json());
    assert.equal(snapshot.revision, revision, 'The homepage only reads learning facts.');
    return snapshot.planContext.wordProgress;
  }

  addBook('first', [first, duplicate, otherSense, outside]);
  assert.deepEqual(await progress(), { lifetime: 0, bookId: 'first', completed: 0, total: 3 });
  const prompt = currentTranslation(f.day());
  assert.ok(prompt);
  f.act({
    ...f.context(),
    type: 'submit_translation',
    taskId: prompt.id,
    answer: '一份待确认的原答',
  });
  assert.deepEqual(await progress(), { lifetime: 0, bookId: 'first', completed: 0, total: 3 });
  f.act({ ...f.context(), type: 'advance_translation', taskId: prompt.id });
  assert.deepEqual(await progress(), { lifetime: 1, bookId: 'first', completed: 1, total: 3 });
  f.translate();

  for (const order of ['source', 'random'] as const) {
    select('first-a1', order);
    assert.equal(vocabulary.snapshot().activeWords.length, 1);
    assert.deepEqual(await progress(), { lifetime: 2, bookId: 'first', completed: 1, total: 3 });
  }
  addBook('second', [first, second, outside]);
  assert.deepEqual(await progress(), { lifetime: 2, bookId: 'second', completed: 2, total: 3 });
  select(null);
  assert.deepEqual(await progress([second, duplicate, first, otherSense, outside]), {
    lifetime: 2,
    bookId: null,
    completed: 2,
    total: 4,
  });
  f.setDate('2026-11-18T02:00:00Z');
  assert.equal(f.preview().completedNewCount, 0);
  assert.deepEqual(await progress([outside]), {
    lifetime: 2,
    bookId: null,
    completed: 0,
    total: 1,
  });
});

test('translation eligibility distinguishes the English question from a consulted answer across reopening', async (t) => {
  for (const scenario of ['source prompt', 'chat', 'lookup', 'unscoped view'] as const)
    await t.test(scenario, async (t) => {
      const f = await fixture(t, 1, 1);
      f.begin();
      f.prepare();
      f.finishMemory();
      f.finishSpelling();
      f.startWriting();
      const task = currentTranslation(f.day());
      assert.ok(task);
      assert.equal(task.direction, 'englishToChinese');
      const word = task.sentence.word;
      const ctx = { ...f.context(), word };
      f.setDate('2026-11-17T03:00:00Z');
      f.act({ ...ctx, type: 'record_card_view', taskId: task.id });
      f.act({ target: 'daily', type: 'hide_card', word });
      f.act({ ...ctx, type: 'record_card_view', taskId: task.id });
      f.act({
        ...ctx,
        type: 'record_exposure',
        source: 'audio',
        kind: 'potentialHelp',
        audioKind: 'sentence',
        translationPromptAudio: true,
        focusIds: [],
      });
      if (scenario === 'chat') {
        f.act({
          ...ctx,
          type: 'record_exposure',
          source: 'chat',
          kind: 'potentialHelp',
          focusIds: [],
        });
        f.setDate('2026-11-17T04:00:00Z');
      } else if (scenario === 'lookup') {
        f.act({ target: 'daily', type: 'record_browse_views', words: [word] });
        f.setDate('2026-11-17T04:00:00Z');
      } else if (scenario === 'unscoped view')
        f.act({ target: 'daily', type: 'record_card_view', word });
      f.reopen();
      f.translate();
      const source = f.store.pendingAssessments()[0];
      assert.ok(source);
      const eligibility = z
        .object({ meaning: z.boolean(), spelling: z.boolean(), taskHelp: z.boolean() })
        .parse(source.learningEvidence.eligibility);
      assert.deepEqual(eligibility, {
        meaning: scenario === 'source prompt',
        spelling: false,
        taskHelp: scenario === 'chat' || scenario === 'lookup',
      });
    });
});

test('spelling hints in the current review attempt remain supported after five minutes', async (t) => {
  const f = await fixture(t, 1, 1);
  f.begin();
  f.prepare();
  f.group();
  f.setDate('2026-11-18T02:00:00Z');
  f.begin();
  const word = f.day().review?.queue[0];
  assert.ok(word);
  const ctx = { ...f.context(), session: 'review' as const, word };
  f.act({ ...ctx, type: 'choose_judgment', judgment: 'clear' });
  f.act({ ...ctx, type: 'advance_judgment' });
  f.act({
    ...ctx,
    type: 'record_exposure',
    source: 'audio',
    kind: 'potentialHelp',
    audioKind: 'word',
    focusIds: [],
  });
  f.setDate('2026-11-18T02:10:00Z');
  f.finishSpelling('review');
  const first = f.day().review?.spellingAttempts[0];
  assert.ok(first?.helpDuringAttempt);
  f.act({ ...f.context(), type: 'complete_review' });
  const result = f.store.snapshot().scheduling.flow.events.find((e) => e.id.endsWith('/spelling'));
  assert.ok(result);
  assert.equal(result.spelling, null);
  assert.equal(result.evidence, 'learning');
});

test('finishing another translation inside the recall interval is an intervening target', async (t) => {
  const f = await fixture(t, 2, 2);
  f.begin();
  f.prepare();
  f.finishMemory();
  f.finishSpelling();
  f.startWriting();
  const first = currentTranslation(f.day());
  const secondWord = f
    .day()
    .flow?.translationWords.find((word) => word.spelling !== first?.sentence.word.spelling);
  assert.ok(first && secondWord);
  f.setDate('2026-11-17T02:30:00Z');
  f.act({ target: 'daily', type: 'record_browse_views', words: [secondWord] });
  f.translate();
  const second = currentTranslation(f.day());
  assert.equal(second?.sentence.word.spelling, secondWord.spelling);
  f.setDate('2026-11-17T02:31:30Z');
  f.translate();
  const source = f.store
    .pendingAssessments()
    .find((item) => item.word.spelling === secondWord.spelling);
  assert.ok(source);
  const eligibility = z.object({ meaning: z.boolean() }).parse(source.learningEvidence.eligibility);
  assert.equal(eligibility.meaning, true);
});

test('skipping one group after spelling preserves other translations and schedules each skipped word', async (t) => {
  const f = await fixture(t, 6, 2);
  f.begin();
  f.prepare();
  f.group();
  const first = f.day();
  const originalAssessments = f.store.snapshot().assessmentSources;
  const groupId = first.flow?.groupId;
  assert.ok(groupId);
  const skip = { ...f.context(), type: 'skip_group_translation' as const, groupId };
  assert.throws(() => f.act(skip), /拼写完成后/);
  f.finishMemory();
  const missed = f.day().learning?.queue[0];
  assert.ok(missed);
  f.act({
    ...f.context(),
    type: 'submit_spelling',
    session: 'learning',
    word: missed,
    answer: 'incorrect',
    advanceOnCorrect: false,
  });
  f.finishSpelling();
  const before = f.day();
  const groupWords = before.flow?.groupWords;
  assert.ok(groupWords);
  assert.throws(() => f.act({ ...skip, groupId: randomUUID() }), /当前组/);
  const command = miniCommandSchema.parse({
    requestId: randomUUID(),
    expectedRevision: f.store.snapshot().revision,
    action: skip,
  });
  const accepted = f.store.command(command);
  assert.deepEqual(f.store.command(command), accepted);
  assert.throws(() => f.act(skip), /当前组/);
  const skipped = f.day();
  assert.equal(skipped.flow?.groups[1]?.translationSkipped, true);
  assert.deepEqual(skipped.flow?.groups[1]?.translationAttemptIds, []);
  assert.deepEqual(skipped.flow?.groups[1]?.spelling, before.learning);
  assert.equal(skipped.flow?.groupIndex, 3);
  assert.deepEqual(skipped.translation, first.translation);
  assert.equal(skipped.translationIndex, 2);
  assert.deepEqual(skipped.flow?.translationWords, first.flow?.translationWords);
  assert.deepEqual(skipped.directions, first.directions);
  assert.deepEqual(accepted.assessmentSources, originalAssessments);
  assert.equal(f.preview().completedNewCount, 4);
  const events = accepted.scheduling.flow.events.filter((event) => event.sourceId === groupId);
  assert.deepEqual(
    events.map((event) => event.word),
    groupWords,
  );
  assert.equal(new Set(events.map((event) => event.id)).size, groupWords.length);
  for (const event of events) {
    assert.equal(event.kind, 'completion');
    assert.equal(event.nextDay, true);
    assert.equal(event.meaning, null);
    assert.equal(event.spelling, null);
  }
  assert.equal(
    events.find((event) => event.word.spelling === missed.spelling)?.reviewCeilingDays,
    2,
  );

  f.finishMemory();
  f.finishSpelling();
  const nextGroupId = f.day().flow?.groupId;
  assert.ok(nextGroupId);
  f.startWriting();
  assert.equal(currentTranslation(f.day())?.id, `${first.id}/2`);
  f.translate();
  assert.throws(() => f.act({ ...skip, groupId: nextGroupId }), /已有翻译进度/);
  assert.equal(currentTranslation(f.day())?.id, `${first.id}/3`);
  f.translate();
  assert.equal(f.preview().completedNewCount, 6);
  assert.equal(f.preview().todayCompleted, true);
  assert.equal(f.preview().dueCount, 0);
  const finished = f.store.snapshot();
  assert.equal(finished.assessmentSources.length, 4);
  f.reopen();
  assert.deepEqual(f.store.snapshot(), finished);
  f.setDate('2026-11-18T02:00:00Z');
  assert.equal(f.preview().dueCount, 6);
});

test('skipping the last group completes the daily plan and leaves no translation work', async (t) => {
  const f = await fixture(t, 2, 2);
  f.begin();
  f.prepare();
  f.finishMemory();
  f.finishSpelling();
  const groupId = f.day().flow?.groupId;
  assert.ok(groupId);
  f.act({ ...f.context(), type: 'skip_group_translation', groupId });
  assert.equal(f.preview().todayCompleted, true);
  assert.equal(f.preview().completedNewCount, 2);
  assert.equal(f.preview().canContinue, false);
  assert.equal(f.preview().canStartExtraGroup, true);
  assert.deepEqual(f.day().translation, []);
  assert.deepEqual(f.store.pendingAssessments(), []);
});

test('a group waiting for its first translation prompt can finish without the model', async (t) => {
  const f = await fixture(t, 2, 2);
  f.begin();
  f.prepare();
  f.finishMemory();
  f.finishSpelling();
  const before = f.day();
  const groupId = before.flow?.groupId;
  assert.ok(groupId);
  f.act({ ...f.context(), type: 'complete_learning' });
  assert.equal(f.day().phase, 'translation');
  assert.equal(currentTranslation(f.day()), undefined);
  f.act({ ...f.context(), type: 'skip_group_translation', groupId });
  assert.deepEqual(f.day().flow?.groups.at(-1)?.spelling, before.learning);
  assert.deepEqual(f.day().translation, []);
  assert.equal(f.preview().completedNewCount, 2);
});

test('skipping an unanswered worksheet leaves the next group with an empty first draft', async (t) => {
  const f = await fixture(t, 4, 2);
  f.begin();
  f.prepare();
  f.finishMemory();
  f.finishSpelling();
  f.startWriting();
  const first = currentTranslation(f.day());
  const groupId = f.day().flow?.groupId;
  assert.ok(first && groupId);
  f.act({ ...f.context(), type: 'translation_draft', taskId: first.id, draft: '还没交卷' });
  f.act({ ...f.context(), type: 'skip_group_translation', groupId });
  f.finishMemory();
  f.finishSpelling();
  f.startWriting();
  assert.equal(currentTranslation(f.day())?.id, first.id);
  assert.notEqual(f.day().flow?.groupId, groupId);
  assert.deepEqual(f.day().translation, []);
  assert.equal(f.day().translationDraft, '');
});

test('the long-term no-translation plan finishes spelling groups and an extra group without writing', async (t) => {
  const f = await fixture(t, 4, 2);
  const original = f.store.snapshot().planning.longTerm;
  const setPlan = (plan: typeof original) =>
    f.act({ type: 'set_long_term_plan', target: 'daily', plan });
  setPlan({ ...original, skipTranslation: true });
  setPlan(original); // An older plan writer can omit the new preference.
  f.reopen();
  assert.equal(f.store.snapshot().planning.longTerm.skipTranslation, true);
  f.begin();
  f.prepare();
  f.finishMemory();
  const first = f.day().flow?.groupId;
  assert.ok(first);
  f.finishSpelling();
  assert.equal(f.day().flow?.groups[0]?.id, first);
  assert.equal(f.day().flow?.groups[0]?.translationSkipped, true);
  assert.equal(f.preview().completedNewCount, 2);
  assert.equal(f.day().learning, undefined);
  f.finishMemory();
  while (f.day().learning?.phase === 'spelling') {
    const word = f.day().learning?.queue[0];
    assert.ok(word);
    f.act({
      ...f.context(),
      type: 'submit_spelling',
      session: 'learning',
      word,
      answer: word.spelling,
      advanceAfterCorrect: true,
    });
  }
  assert.equal(f.preview().todayCompleted, true);
  assert.equal(f.preview().completedNewCount, 4);
  f.begin({ extraGroupForDate: f.preview().date });
  f.prepare();
  f.finishMemory();
  f.finishSpelling();
  assert.equal(f.preview().canContinue, false);
  assert.equal(f.preview().completedNewCount, 6);
  const final = f.store.snapshot();
  assert.deepEqual(
    f.day().flow?.groups.map((group) => group.translationSkipped),
    [true, true, true],
  );
  assert.deepEqual(f.day().flow?.translationWords, []);
  assert.deepEqual(f.day().translation, []);
  assert.deepEqual(final.assessmentSources, []);
  assert.equal(
    final.scheduling.flow.events.filter((event) => event.kind === 'completion').length,
    6,
  );
  f.reopen();
  assert.deepEqual(f.store.snapshot(), final);
  f.setDate('2026-11-18T02:00:00Z');
  assert.equal(f.preview().dueCount, 6);
});

test('the no-translation setting preserves open writing and applies to a spelled group when resumed', async (t) => {
  const f = await fixture(t, 3, 1);
  const original = f.store.snapshot().planning.longTerm;
  const setSkipTranslation = (skipTranslation: boolean) =>
    f.act({ type: 'set_long_term_plan', target: 'daily', plan: { ...original, skipTranslation } });
  f.begin();
  f.prepare();
  f.finishMemory();
  f.finishSpelling();
  f.startWriting();
  const writing = currentTranslation(f.day());
  assert.ok(writing);
  setSkipTranslation(true);
  assert.deepEqual(currentTranslation(f.day()), writing);
  f.translate();
  setSkipTranslation(false);
  f.finishMemory();
  f.finishSpelling();
  assert.equal(f.day().learning?.phase, 'finished');
  f.act({ ...f.context(), type: 'pause', paused: true });
  setSkipTranslation(true);
  assert.equal(f.preview().completedNewCount, 1);
  f.begin();
  assert.equal(f.preview().completedNewCount, 2);
  assert.equal(f.day().flow?.groups[1]?.translationSkipped, true);
  setSkipTranslation(false);
  f.finishMemory();
  f.finishSpelling();
  f.startWriting();
  assert.equal(currentTranslation(f.day())?.id, `${f.day().id}/1`);
  f.translate();
  assert.equal(f.preview().completedNewCount, 3);
  assert.equal(f.store.snapshot().assessmentSources.length, 2);
});
