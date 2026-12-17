import {
  miniSentenceSchema,
  type MiniDay,
  type MiniSentence,
  type MiniSnapshot,
  type MiniWord,
} from '@lingoweave/contracts';
import { miniGroupExampleWords } from './mini-flow.js';
import type { ExampleTarget } from './mini-example-library.js';
import { wordKey } from './mini-study.js';

export type MiniExampleProvider = (word: MiniWord, level: string) => ExampleTarget['known'];

export function historicalExamples(state: MiniSnapshot) {
  const history = new Map<string, MiniSentence>();
  for (const day of state.ledger.days)
    for (const sentence of day.sentences) {
      const key = wordKey(sentence.word);
      if (!history.has(key) && sentence.english.trim() && sentence.chinese.trim())
        history.set(key, sentence);
    }
  return history;
}

export function exampleLevel(state: MiniSnapshot): string {
  return (
    state.teaching.memories
      .find((item) => item.key === 'english_level')
      ?.value.match(/\b(A1|A2|B1|B2|C1|C2)\b/i)?.[1]
      ?.toUpperCase() ?? 'A1'
  );
}

function openGroups(state: MiniSnapshot) {
  return state.ledger.days.filter(
    (day) => day.flow && day.phase !== 'finished' && day.archivedAt === undefined,
  );
}

/** Capture membership before planning mutates the group, including a possible automatic next review. */
export function assignedExampleWords(state: MiniSnapshot) {
  return new Map(
    openGroups(state).map((day) => [
      day,
      {
        reviewCount: day.reviewWords.length,
        groupId: day.flow?.groupId,
        groupTarget: day.flow?.groupTarget ?? 0,
        words: miniGroupExampleWords(day),
      },
    ]),
  );
}

function clearReviews(state: MiniSnapshot) {
  const streaks = new Map<string, number>();
  const judgments = state.scheduling.flow.events
    .filter((event) => event.kind === 'review' && event.evidence === 'self_report')
    .sort((a, b) => a.occurredAt - b.occurredAt);
  for (const event of judgments) {
    const key = wordKey(event.word);
    // A helped judgment has no rating. Neither it nor a later spelling result earns a step.
    streaks.set(key, event.meaning === 'Good' ? (streaks.get(key) ?? 0) + 1 : 0);
  }
  return streaks;
}

function presentedWords(state: MiniSnapshot, day: MiniDay) {
  const seen = new Set(
    [
      ...day.studiedWords,
      ...(day.flow?.window.events ?? []),
      ...(day.review?.judgmentEvents ?? []),
      ...(day.review?.clearedJudgments ?? []),
    ].map(({ word }) => wordKey(word)),
  );
  for (const item of state.teaching.exposures)
    if (item.dayId === day.id) seen.add(wordKey(item.word));
  for (const item of state.practice.dictations)
    if (item.dayId === day.id) seen.add(wordKey(item.word));
  // The first visit is allocated while the preparation page may still show zero examples.
  const visit = day.flow?.window.visit;
  if (visit && (visit.initial !== undefined || visit.draft)) seen.add(wordKey(visit.word));
  return seen;
}

function exampleFor(
  provider: MiniExampleProvider,
  word: MiniWord,
  level: string,
  streak: number,
): MiniSentence | undefined {
  try {
    const examples = provider({ ...word }, level);
    for (const candidate of [
      streak >= 2 && examples.extension,
      streak >= 1 && examples.usage,
      examples.base,
    ]) {
      if (!candidate) continue;
      const parsed = miniSentenceSchema.safeParse(candidate);
      if (
        parsed.success &&
        wordKey(parsed.data.word) === wordKey(word) &&
        parsed.data.english.trim() &&
        parsed.data.chinese.trim()
      )
        return { ...parsed.data, word };
    }
  } catch {
    // The library is optional. Keep historical examples and the ordinary preparation path usable.
  }
}

// The batch keeps old base sentences in the ledger. Extra practice can admit
// words beyond the candidates copied when the day was first created.
function newWordLookup(state: MiniSnapshot, provider: MiniExampleProvider, level: string) {
  let history: Map<string, MiniSentence> | undefined;
  return (word: MiniWord) => {
    const original = (history ??= historicalExamples(state)).get(wordKey(word));
    return original ? { ...original, word } : exampleFor(provider, word, level, 0);
  };
}

export function missingGroupExamples(
  state: MiniSnapshot,
  day: MiniDay,
  provider: MiniExampleProvider,
) {
  if (!day.flow || day.learning || day.phase === 'finished') return [];
  const seen = presentedWords(state, day);
  for (const sentence of day.sentences) seen.add(wordKey(sentence.word));
  const lookup = newWordLookup(state, provider, exampleLevel(state));
  return miniGroupExampleWords(day).flatMap((word) => {
    if (seen.has(wordKey(word))) return [];
    const sentence = lookup(word);
    return sentence ? [sentence] : [];
  });
}

/** Freeze one sentence per newly assigned sense in the same transaction as the group. */
export function selectGroupExamples(
  state: MiniSnapshot,
  assigned: ReturnType<typeof assignedExampleWords>,
  provider: MiniExampleProvider,
  resuming: boolean,
) {
  let streaks: Map<string, number> | undefined;
  for (const day of openGroups(state)) {
    const previous = assigned.get(day);
    const resume = resuming && previous && !day.paused && day.id === state.planning.activeDayId;
    const reviewCount = previous?.reviewCount ?? 0;
    // A resize appends reviews. Existing cards keep their sentence, including on resume.
    const resumeReview =
      resume &&
      day.phase === 'review' &&
      day.review?.phase === 'judgment' &&
      !day.review.relearning;
    const newTargets =
      day.flow &&
      !day.learning &&
      !day.flow.goalReached &&
      (resume ||
        previous?.groupId !== day.flow.groupId ||
        previous.groupTarget < day.flow.groupTarget);
    if (day.reviewWords.length <= reviewCount && !resumeReview && !newTargets) continue;
    const level = exampleLevel(state);
    const bindings = new Map(day.sentences.map((item, index) => [wordKey(item.word), index]));
    let seen: Set<string> | undefined;
    const wasPresented = (key: string) => (seen ??= presentedWords(state, day)).has(key);
    for (const [position, word] of day.reviewWords.entries()) {
      const key = wordKey(word);
      const index = bindings.get(key);
      if (position < reviewCount && (!resumeReview || index !== undefined || wasPresented(key)))
        continue;
      streaks ??= clearReviews(state);
      const streak = streaks.get(key) ?? 0;
      // Planning already copies the original example for this sense when one exists.
      if (index !== undefined && !streak) continue;
      const selected = exampleFor(provider, word, level, streak);
      if (!selected) continue;
      if (index !== undefined) day.sentences[index] = selected;
      else day.sentences.push(selected);
    }
    if (!newTargets) continue;
    const lookup = newWordLookup(state, provider, level);
    const frozen = new Set(previous?.words.map(wordKey));
    for (const word of miniGroupExampleWords(day)) {
      const key = wordKey(word);
      if (bindings.has(key) || (resume ? wasPresented(key) : frozen.has(key))) continue;
      const selected = lookup(word);
      if (selected) day.sentences.push(selected);
    }
  }
}
