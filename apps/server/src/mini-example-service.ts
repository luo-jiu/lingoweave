import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import {
  miniExampleProgressSchema,
  type MiniAudioTarget,
  type MiniExampleControl,
  type MiniExampleProgress,
  type MiniSentence,
  type MiniSnapshot,
  type MiniVocabularySnapshot,
} from '@lingoweave/contracts';
import { CodexError } from './codex/transport.js';
import { LearningError } from './learning-store.js';
import type { MiniAudioService } from './mini-audio-service.js';
import {
  batchModel,
  examplePrompt,
  exampleSlots,
  missingSlots,
  type ExampleTarget,
  type MiniExampleLibrary,
} from './mini-example-library.js';
import { generateExampleBatch } from './mini-example-model.js';
import { exampleLevel, historicalExamples } from './mini-example-selection.js';
import { wordKey } from './mini-study.js';
import { miniCompletedWordKeys } from './mini-vocabulary-store.js';

interface Options {
  study: () => MiniSnapshot;
  vocabulary: () => MiniVocabularySnapshot;
  audio: Pick<MiniAudioService, 'prewarm'>;
  foregroundBusy: () => boolean;
  inputVersion?: () => string;
  cwd: string;
  executable?: string;
  generate?: typeof generateExampleBatch;
  retryDelayMs?: number;
}

function initial(state: MiniSnapshot, vocabulary: MiniVocabularySnapshot, deckId: string) {
  if (!vocabulary.activeWords.length || vocabulary.activeDeckId !== deckId)
    throw new LearningError('EXAMPLE_DECK_CHANGED', '请确认当前词书及等级后重新开始。');
  const completed = miniCompletedWordKeys(state.ledger);
  const words = vocabulary.activeWords.length;
  return miniExampleProgressSchema.parse({
    status: 'running',
    deckId,
    vocabularyRevision: vocabulary.revision,
    level: exampleLevel(state),
    ...batchModel,
    words,
    studiedWords: vocabulary.activeWords.filter((word) => completed.has(wordKey(word))).length,
    sentencesReady: 0,
    sentencesTotal: words * exampleSlots.length,
    audioReady: 0,
    audioTotal: words * (1 + exampleSlots.length),
    failedBatches: 0,
    failedAudio: 0,
    message: null,
  });
}

function matches(
  progress: MiniExampleProgress,
  state: MiniSnapshot,
  vocabulary: MiniVocabularySnapshot,
) {
  return (
    progress.vocabularyRevision === vocabulary.revision &&
    progress.deckId === vocabulary.activeDeckId &&
    progress.level === exampleLevel(state) &&
    progress.model === batchModel.model &&
    progress.effort === batchModel.effort
  );
}

const fatalCodes = new Set([
  'CODEX_MODEL_UNAVAILABLE',
  'CODEX_EFFORT_UNAVAILABLE',
  'CODEX_LOGIN_REQUIRED',
  'CODEX_TOOL_SCOPE',
  'TTS_UNAVAILABLE',
]);
const codeOf = (error: unknown) =>
  error instanceof CodexError || error instanceof LearningError ? error.code : 'BATCH_FAILED';

export class MiniExampleService {
  private active?: { controller: AbortController; done: Promise<void> };
  private progress: MiniExampleProgress | null;
  private closing = false;
  constructor(
    readonly library: MiniExampleLibrary,
    private readonly options: Options,
  ) {
    this.progress = library.progress();
  }
  status() {
    return this.progress && { ...this.progress };
  }
  resume() {
    const previous = this.progress;
    if (previous?.status !== 'running' || this.active || this.closing) return;
    const state = this.options.study(),
      vocab = this.options.vocabulary();
    if (!matches(previous, state, vocab)) {
      previous.status = 'stopped';
      previous.message = '词书、例句水平或生成配置已变化，请按新设置重新开始。';
      this.library.saveProgress(previous);
      return;
    }
    this.start(state, vocab, previous.deckId);
  }
  async control(input: MiniExampleControl) {
    if (this.closing) throw new LearningError('SERVICE_NOT_READY', '服务正在关闭。', 503);
    if (input.action === 'stop') {
      if (this.active) {
        if (this.progress) {
          this.progress.status = 'stopped';
          this.library.saveProgress(this.progress);
        }
        this.active.controller.abort();
        await this.active.done;
      }
    } else if (!this.active) {
      this.start(this.options.study(), this.options.vocabulary(), input.deckId);
    } else if (this.progress?.deckId !== input.deckId || this.progress.status !== 'running') {
      throw new LearningError('EXAMPLE_BUSY', '已有批量任务，请先停止该任务。');
    }
    return this.status();
  }
  private start(state: MiniSnapshot, vocabulary: MiniVocabularySnapshot, deckId: string) {
    const progress = initial(state, vocabulary, deckId);
    this.library.saveProgress(progress);
    this.progress = progress;
    const controller = new AbortController();
    const version = this.options.inputVersion?.();
    const done = setImmediate()
      .then(() => this.run(state, vocabulary, progress, controller, version))
      .catch(() => {
        if (!controller.signal.aborted) {
          progress.status = 'incomplete';
          progress.message = '准备任务中断，已保存的材料保留。';
          try {
            this.library.saveProgress(progress);
          } catch {
            /* A storage failure must not stop study. */
          }
        }
      })
      .finally(() => {
        this.active = undefined;
      });
    this.active = { controller, done };
  }
  private async run(
    state: MiniSnapshot,
    vocabulary: MiniVocabularySnapshot,
    progress: MiniExampleProgress,
    controller: AbortController,
    version: string | undefined,
  ) {
    const { signal } = controller;
    const { audio, generate = generateExampleBatch, retryDelayMs = 2000 } = this.options;
    let history = historicalExamples(state);
    const upcoming: ExampleTarget[] = [],
      prepared: ExampleTarget[] = [];
    for (const [index, word] of vocabulary.activeWords.entries()) {
      if (index % 40 === 0) await setImmediate(undefined, { signal });
      const known = this.library.lookup(word, progress.level);
      const saved = history.get(wordKey(word));
      if (saved && !known.base) known.base = { ...saved, word };
      progress.sentencesReady += Object.keys(known).length;
      (saved ? prepared : upcoming).push({ word, known });
    }
    const soon = upcoming.slice(0, 60);
    const planned = [...soon, ...prepared, ...upcoming.slice(60)];
    const missing = planned.filter((item) => missingSlots(item).length);
    const priorityKeys = new Set(soon.map((item) => wordKey(item.word)));
    const primary: MiniAudioTarget[] = [],
      ordinary: MiniAudioTarget[] = [],
      later: MiniAudioTarget[] = [];
    const enqueue = (sentence: MiniSentence, base: boolean) => {
      const queue = !base ? later : priorityKeys.has(wordKey(sentence.word)) ? primary : ordinary;
      queue.push({ kind: 'sentence', sentence });
    };
    for (const { word, known } of planned) {
      (priorityKeys.has(wordKey(word)) ? primary : ordinary).push({ kind: 'word', word });
      for (const slot of exampleSlots) {
        const sentence = known[slot];
        if (sentence) enqueue(sentence, slot === 'base');
      }
    }
    this.library.saveProgress(progress);
    const checkScope = () => {
      signal.throwIfAborted();
      const current = this.options.inputVersion?.();
      if (current !== undefined && current === version) return;
      const next = this.options.study();
      if (!matches(progress, next, this.options.vocabulary())) {
        progress.status = 'stopped';
        progress.message = '词书或例句水平已变化。请按新设置重新开始。';
        this.library.saveProgress(progress);
        controller.abort();
        signal.throwIfAborted();
      }
      history = historicalExamples(next);
      version = current;
    };
    const includeNewBases = (batch: ExampleTarget[]) => {
      for (const target of batch) {
        const saved = history.get(wordKey(target.word));
        if (saved && !target.known.base) {
          target.known.base = { ...saved, word: target.word };
          progress.sentencesReady++;
          enqueue(target.known.base, true);
        }
      }
    };
    let halted = false;
    let failures = 0,
      producing = true;
    const produce = async () => {
      while (missing.length && !halted && failures < 2) {
        let batch = missing.splice(0, 20);
        let saved = false;
        for (let attempt = 0; attempt < 2; attempt++) {
          while (this.options.foregroundBusy()) await delay(1000, undefined, { signal });
          if (halted || failures >= 2) return;
          checkScope();
          includeNewBases(batch);
          batch = batch.filter((item) => missingSlots(item).length);
          if (!batch.length) break;
          try {
            await generate({
              ...batchModel,
              cwd: this.options.cwd,
              executable: this.options.executable,
              signal,
              prompt: examplePrompt(batch, progress.level),
              accept: (value) => {
                checkScope();
                const rows = this.library.commit(batch, progress.level, value, history);
                includeNewBases(batch);
                saved = true;
                failures = 0;
                progress.sentencesReady += rows.length;
                for (const row of rows) enqueue(row.sentence, row.slot === 'base');
                this.library.saveProgress(progress);
              },
            });
            if (!saved) throw new Error('Missing submission');
          } catch (error) {
            signal.throwIfAborted();
            if (saved) break;
            const code = codeOf(error);
            const fatal = fatalCodes.has(code);
            if (attempt === 0 && !fatal) {
              await delay(retryDelayMs, undefined, { signal });
              continue;
            }
            halted ||= fatal;
            failures++;
            progress.failedBatches++;
            progress.message = '例句生成未完成（' + code + '），重新开始可补缺。';
            this.library.saveProgress(progress);
          }
          break;
        }
      }
    };
    const synthesize = async () => {
      let errors = 0,
        checkedAt = Date.now();
      while (!signal.aborted) {
        if (Date.now() - checkedAt > 30000) {
          checkScope();
          checkedAt = Date.now();
        }
        const target = primary.shift() ?? ordinary.shift() ?? later.shift();
        if (!target) {
          if (!producing) break;
          await delay(250, undefined, { signal });
          continue;
        }
        let retried = false;
        for (;;) {
          signal.throwIfAborted();
          try {
            const result = await audio.prewarm(target, signal);
            if (result.status === 'busy') {
              await delay(500, undefined, { signal });
              continue;
            }
            if (target.kind === 'sentence')
              this.library.markAudioVerified(progress.level, target.sentence);
            errors = 0;
            progress.audioReady++;
            if (result.status === 'created' || progress.audioReady % 20 === 0)
              this.library.saveProgress(progress);
          } catch (error) {
            signal.throwIfAborted();
            const code = codeOf(error);
            const fatal = fatalCodes.has(code);
            if (!retried && !fatal) {
              retried = true;
              await delay(retryDelayMs, undefined, { signal });
              continue;
            }
            progress.failedAudio++;
            progress.message = '部分音频未就绪（' + code + '），重新开始可补缺。';
            this.library.saveProgress(progress);
            if (fatal || ++errors >= 3) return;
          }
          break;
        }
      }
    };
    const workers = [produce(), produce()];
    const text = Promise.all(workers).finally(() => {
      producing = false;
    });
    const speech = synthesize();
    try {
      await Promise.all([text, speech]);
      checkScope();
      progress.status =
        progress.sentencesReady === progress.sentencesTotal &&
        progress.audioReady === progress.audioTotal
          ? 'completed'
          : 'incomplete';
      this.library.saveProgress(progress);
    } catch (error) {
      if (!signal.aborted) {
        progress.status = 'incomplete';
        progress.message = '准备任务中断，已保存的材料保留。';
        controller.abort();
      }
      await Promise.allSettled([...workers, speech]);
      if (!this.closing) this.library.saveProgress(progress);
      throw error;
    }
  }
  async close() {
    if (this.closing) return;
    this.closing = true;
    this.active?.controller.abort();
    await this.active?.done;
    this.library.close();
  }
}
