import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  miniAudioAssetSchema,
  miniAudioJobSchema,
  miniAudioPlaybackReceiptSchema,
  miniAudioRequestSchema,
  miniAudioSnapshotSchema,
  miniAudioVoiceSchema,
  miniCommandSchema,
  miniAudioProfileSchema,
  miniAudioTargetSchema,
  type MiniAudioAsset,
  type MiniAudioJob,
  type MiniAudioPlayback,
  type MiniAudioPlaybackReceipt,
  type MiniAudioRequest,
  type MiniAudioResult,
  type MiniAudioSnapshot,
  type MiniAudioVoice,
  type MiniCommand,
  type MiniSentence,
} from '@lingoweave/contracts';
import { LearningError } from './learning-store.js';
import { swiftTime } from './mini-study.js';

const bodyRow = z.object({ body: z.string() });
const assetFileSchema = z.object({
  id: miniAudioAssetSchema.shape.id,
  fileName: miniAudioAssetSchema.shape.fileName,
});
const referenceSchema = z.object({
  targetKey: z.string(),
  jobId: z.string().nullable(),
  assetId: z.string().nullable(),
});
const inputSchema = z.object({
  profile: miniAudioProfileSchema,
  instructions: z.string(),
  text: z.string(),
  normalizedText: z.string(),
  target: miniAudioTargetSchema,
});
const pendingSchema = z.object({
  input: z.unknown(),
  receipt: miniAudioPlaybackReceiptSchema,
  command: miniCommandSchema.nullable(),
  observedAt: z.number().finite().optional(),
});
export type AudioGenerationInput = z.infer<typeof inputSchema>;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const busy = (job: MiniAudioJob) => job.status === 'queued' || job.status === 'running';

export function pickMiniAudioVoice(
  random: () => number = Math.random,
  jobs: MiniAudioJob[] = [],
  targetKey?: string,
): MiniAudioVoice {
  let candidates = miniAudioVoiceSchema.options;
  for (let i = jobs.length - 1; i >= 0 && candidates.length > 1; i--) {
    const previous = jobs[i];
    if (!previous || previous.targetKey !== targetKey) continue;
    if (previous.status !== 'failed') break;
    candidates = candidates.filter((voice) => voice !== previous.voice);
  }
  const index = Math.min(
    candidates.length - 1,
    Math.max(0, Math.floor(random() * candidates.length)),
  );
  return candidates[index] ?? 'ryan';
}

export class MiniAudioStore {
  private phraseHistory?: { changes: number; items: { sentence: MiniSentence; at: number }[] };
  private readonly db: DatabaseSync;
  // Asset metadata is append-only. Resolve current pointers from SQLite on each access.
  private readonly committedAssets = new Map<string, MiniAudioAsset>();
  private closed = false;
  constructor(
    filename: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(filename);
    try {
      if (filename !== ':memory:') chmodSync(filename, 0o600);
      const version = z
        .object({ user_version: z.number().int() })
        .parse(this.db.prepare('PRAGMA user_version').get()).user_version;
      if (version > 2) throw new Error('Audio data was created by a newer LingoWeave version.');
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
      if (version < 2)
        this.transaction(() => {
          this.db.exec(`
        CREATE TABLE IF NOT EXISTS audio_state(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS audio_requests(id TEXT PRIMARY KEY,hash TEXT NOT NULL,result TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS audio_current(target_key TEXT PRIMARY KEY,asset_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS audio_prewarm(asset_id TEXT PRIMARY KEY,identity_key TEXT NOT NULL,body TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS audio_prewarm_identity ON audio_prewarm(identity_key);
        CREATE TABLE IF NOT EXISTS audio_activated(asset_id TEXT PRIMARY KEY REFERENCES audio_prewarm(asset_id));
        CREATE TABLE IF NOT EXISTS audio_inputs(id TEXT PRIMARY KEY,body TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS audio_authorizations(id TEXT PRIMARY KEY,hash TEXT NOT NULL,body TEXT NOT NULL);
        PRAGMA user_version=2;`);
        });
      this.db
        .prepare('INSERT OR IGNORE INTO audio_state(id,body) VALUES(1,?)')
        .run(
          JSON.stringify({ schemaVersion: 1, revision: 0, assets: [], jobs: [], playbacks: [] }),
        );
      for (const asset of this.raw().assets) this.committedAssets.set(asset.id, asset);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  private raw(): MiniAudioSnapshot {
    return miniAudioSnapshotSchema.parse(
      JSON.parse(
        bodyRow.parse(this.db.prepare('SELECT body FROM audio_state WHERE id=1').get()).body,
      ),
    );
  }
  private visible() {
    const state = this.raw();
    const activated = this.db
      .prepare(
        `SELECT body FROM audio_activated AS used
         JOIN audio_prewarm USING(asset_id) ORDER BY used.rowid`,
      )
      .all();
    for (const row of activated)
      state.assets.push(miniAudioAssetSchema.parse(JSON.parse(bodyRow.parse(row).body)));
    // Each activation is append-only and becomes visible exactly once.
    state.revision += activated.length;
    return state;
  }
  snapshot(): MiniAudioSnapshot {
    const state = this.visible();
    return { ...state, jobs: state.jobs.slice(-100), playbacks: state.playbacks.slice(-200) };
  }
  dataMetrics() {
    const state = this.raw();
    const staged = this.db
      .prepare(
        `SELECT asset_id AS id, json_extract(body,'$.fileName') AS fileName,
          json_extract(body,'$.target.kind') AS kind FROM audio_prewarm`,
      )
      .all();
    const currentAssets = z
      .number()
      .parse(this.db.prepare('SELECT COUNT(*) AS n FROM audio_current').get()?.n);
    return {
      assets: [
        ...state.assets.map((asset) => ({ id: asset.id, fileName: asset.fileName })),
        ...staged.map((row) => assetFileSchema.parse(row)),
      ],
      wordAssets:
        state.assets.filter((asset) => asset.target.kind === 'word').length +
        staged.filter((row) => row.kind === 'word').length,
      sentenceAssets:
        state.assets.filter((asset) => asset.target.kind === 'sentence').length +
        staged.filter((row) => row.kind === 'sentence').length,
      currentAssets,
      previousAssets: state.assets.length + staged.length - currentAssets,
      pendingJobs: state.jobs.filter((job) => job.status === 'queued' || job.status === 'running')
        .length,
      failedJobs: state.jobs.filter(
        (job) => job.status === 'failed' || job.status === 'interrupted',
      ).length,
    };
  }
  heardSentences() {
    const changes = z.number().parse(this.db.prepare('SELECT total_changes() AS n').get()?.n);
    if (this.phraseHistory?.changes === changes) return this.phraseHistory.items;
    const state = this.visible();
    const starts = new Map<string, number>();
    for (const playback of state.playbacks) {
      if (
        playback.startedAt === null ||
        playback.status !== 'started' ||
        playback.learningRevision === null
      )
        continue;
      starts.set(
        playback.assetId,
        Math.max(playback.startedAt, starts.get(playback.assetId) ?? playback.startedAt),
      );
    }
    const items = state.assets.flatMap((asset) => {
      const at = starts.get(asset.id);
      return at !== undefined && asset.target.kind === 'sentence'
        ? [{ sentence: asset.target.sentence, at }]
        : [];
    });
    this.phraseHistory = { changes, items };
    return items;
  }
  jobs() {
    return this.raw().jobs;
  }
  assets() {
    return this.visible().assets;
  }
  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private atomic<T>(operation: (state: MiniAudioSnapshot) => T): T {
    let added: MiniAudioAsset[] = [];
    const result = this.transaction(() => {
      const state = this.raw();
      const previousLength = state.assets.length;
      const before = JSON.stringify(state);
      const value = operation(state);
      if (JSON.stringify(state) !== before) {
        state.revision++;
        const saved = miniAudioSnapshotSchema.parse(state);
        added = saved.assets.slice(previousLength);
        this.db.prepare('UPDATE audio_state SET body=? WHERE id=1').run(JSON.stringify(saved));
      }
      return value;
    });
    for (const asset of added) this.committedAssets.set(asset.id, asset);
    return result;
  }
  private previous(id: string, input: unknown): string | null {
    const row = this.db
      .prepare('SELECT hash,result FROM audio_requests WHERE id=?')
      .get(id.toLowerCase());
    if (!row) return null;
    const previous = z.object({ hash: z.string(), result: z.string() }).parse(row);
    if (previous.hash !== hash(input))
      throw new LearningError('REQUEST_CONFLICT', '相同请求身份不能用于不同音频操作。');
    return previous.result;
  }
  private remember(id: string, input: unknown, result: string) {
    this.db
      .prepare('INSERT INTO audio_requests(id,hash,result) VALUES(?,?,?)')
      .run(id.toLowerCase(), hash(input), result);
  }
  job(id: string): MiniAudioJob {
    const value = this.raw().jobs.find((job) => job.id === id.toLowerCase());
    if (!value) throw new LearningError('AUDIO_JOB_NOT_FOUND', '找不到这项音频任务。', 404);
    return value;
  }
  asset(id: string): MiniAudioAsset {
    const cached = this.committedAssets.get(id.toLowerCase());
    if (cached) return structuredClone(cached);
    const staged = this.db
      .prepare('SELECT body FROM audio_prewarm WHERE asset_id=?')
      .get(id.toLowerCase());
    if (staged) return miniAudioAssetSchema.parse(JSON.parse(bodyRow.parse(staged).body));
    const value = this.raw().assets.find((asset) => asset.id === id.toLowerCase());
    if (!value) throw new LearningError('AUDIO_ASSET_NOT_FOUND', '找不到这份音频。', 404);
    return value;
  }
  current(targetKey: string): MiniAudioAsset | null {
    const row = this.db
      .prepare('SELECT asset_id FROM audio_current WHERE target_key=?')
      .get(targetKey);
    return row ? this.asset(z.object({ asset_id: z.string() }).parse(row).asset_id) : null;
  }
  prewarmedFor(identityKey: string) {
    return this.db
      .prepare(
        `SELECT body FROM audio_prewarm AS p
         WHERE identity_key=? AND NOT EXISTS
           (SELECT 1 FROM audio_activated WHERE asset_id=p.asset_id)
         ORDER BY rowid DESC`,
      )
      .all(identityKey)
      .map((row) => miniAudioAssetSchema.parse(JSON.parse(bodyRow.parse(row).body)));
  }
  private setCurrent(asset: MiniAudioAsset) {
    this.db
      .prepare(
        'INSERT INTO audio_current(target_key,asset_id) VALUES(?,?) ON CONFLICT(target_key) DO UPDATE SET asset_id=excluded.asset_id',
      )
      .run(asset.targetKey, asset.id);
  }
  // Cold assets stay out of the foreground snapshot and playback transaction until first use.
  savePrewarmed(identityKey: string, raw: MiniAudioAsset) {
    const asset = miniAudioAssetSchema.parse(raw);
    this.transaction(() => {
      this.db
        .prepare('INSERT INTO audio_prewarm(asset_id,identity_key,body) VALUES(?,?,?)')
        .run(asset.id, identityKey, JSON.stringify(asset));
      this.setCurrent(asset);
    });
  }
  private activate(id: string) {
    if (this.committedAssets.has(id)) return true;
    if (!this.db.prepare('SELECT 1 FROM audio_prewarm WHERE asset_id=?').get(id)) return false;
    this.db.prepare('INSERT OR IGNORE INTO audio_activated(asset_id) VALUES(?)').run(id);
    return true;
  }
  input(id: string): AudioGenerationInput {
    return inputSchema.parse(
      JSON.parse(
        bodyRow.parse(this.db.prepare('SELECT body FROM audio_inputs WHERE id=?').get(id)).body,
      ),
    );
  }
  private result(reference: z.infer<typeof referenceSchema>, reused: boolean): MiniAudioResult {
    const job = reference.jobId ? this.job(reference.jobId) : null;
    const assetId = job?.assetId ?? reference.assetId;
    return {
      targetKey: reference.targetKey,
      asset: assetId ? this.asset(assetId) : null,
      job,
      reused,
    };
  }
  replayRequest(input: MiniAudioRequest): MiniAudioResult | null {
    const previous = this.previous(input.requestId, input);
    return previous ? this.result(referenceSchema.parse(JSON.parse(previous)), true) : null;
  }
  request(
    raw: MiniAudioRequest,
    targetKey: string,
    generation: AudioGenerationInput,
    existing: MiniAudioAsset | null,
    random: () => number = Math.random,
  ): { result: MiniAudioResult; dispatch: boolean } {
    const input = miniAudioRequestSchema.parse(raw);
    if (input.operation === 'ensure' && existing) {
      return this.transaction(() => {
        const replay = this.replayRequest(input);
        if (replay) return { result: replay, dispatch: false };
        this.activate(existing.id);
        const reference = { targetKey, jobId: null, assetId: existing.id };
        this.remember(input.requestId, input, JSON.stringify(reference));
        return { result: { targetKey, asset: existing, job: null, reused: true }, dispatch: false };
      });
    }
    return this.atomic((state) => {
      const replay = this.replayRequest(input);
      if (replay) return { result: replay, dispatch: false };
      if (existing) this.activate(existing.id);
      let job = state.jobs.find((job) => job.targetKey === targetKey && busy(job));
      const dispatch = !job;
      if (job && input.operation === 'regenerate' && input.voice && job.voice !== input.voice)
        throw new LearningError('AUDIO_BUSY', '这份音频正在生成，请完成后再更换声线。');
      if (!job) {
        const at = swiftTime(this.now());
        job = miniAudioJobSchema.parse({
          id: randomUUID(),
          requestId: input.requestId,
          targetKey,
          target: input.target,
          operation: input.operation,
          voice: input.voice ?? pickMiniAudioVoice(random, state.jobs, targetKey),
          status: 'queued',
          progress: '等待生成…',
          error: null,
          assetId: null,
          createdAt: at,
          updatedAt: at,
        });
        state.jobs.push(job);
        this.db
          .prepare('INSERT INTO audio_inputs(id,body) VALUES(?,?)')
          .run(job.id, JSON.stringify(inputSchema.parse(generation)));
      }
      const reference = { targetKey, jobId: job.id, assetId: existing?.id ?? null };
      this.remember(input.requestId, input, JSON.stringify(reference));
      return { result: { targetKey, asset: existing, job, reused: !dispatch }, dispatch };
    });
  }
  update(
    id: string,
    status: MiniAudioJob['status'],
    progress: string,
    error: string | null = null,
  ) {
    return this.atomic((state) => {
      const job = state.jobs.find((job) => job.id === id);
      if (!job) throw new LearningError('AUDIO_JOB_NOT_FOUND', '找不到这项音频任务。', 404);
      job.status = status;
      job.progress = progress;
      job.error = error;
      job.updatedAt = swiftTime(this.now());
      return job;
    });
  }
  complete(id: string, raw: MiniAudioAsset) {
    const asset = miniAudioAssetSchema.parse(raw);
    return this.atomic((state) => {
      const job = state.jobs.find((job) => job.id === id);
      if (!job) throw new LearningError('AUDIO_JOB_NOT_FOUND', '找不到这项音频任务。', 404);
      if (job.status === 'completed') return job;
      if (job.targetKey !== asset.targetKey)
        throw new LearningError('AUDIO_TARGET_CHANGED', '音频目标与生成任务不匹配。');
      if (!this.activate(asset.id)) state.assets.push(asset);
      this.setCurrent(asset);
      job.assetId = asset.id;
      job.voice = asset.voice;
      job.status = 'completed';
      job.progress = '音频已就绪';
      job.error = null;
      job.updatedAt = swiftTime(this.now());
      return job;
    });
  }
  authorization(
    input: MiniAudioPlayback,
    observedAt?: number,
  ): { receipt: MiniAudioPlaybackReceipt; command: MiniCommand | null } | null {
    const row = this.db
      .prepare('SELECT hash,body FROM audio_authorizations WHERE id=?')
      .get(input.requestId);
    if (!row) return null;
    const value = z.object({ hash: z.string(), body: z.string() }).parse(row);
    if (value.hash !== hash(observedAt === undefined ? input : { input, observedAt }))
      throw new LearningError('REQUEST_CONFLICT', '相同播放请求不能用于不同词卡或音频。');
    const pending = pendingSchema.parse(JSON.parse(value.body));
    const saved = this.raw().playbacks.find((item) => item.id === pending.receipt.id);
    return { receipt: saved ?? pending.receipt, command: pending.command };
  }
  prepareAuthorization(
    input: MiniAudioPlayback,
    command: MiniCommand | null,
    observedAt?: number,
  ): MiniAudioPlaybackReceipt {
    const receipt: MiniAudioPlaybackReceipt = {
      id: randomUUID(),
      requestId: input.requestId,
      assetId: input.assetId,
      visitId: input.visitId,
      status: 'authorized',
      authorizedAt: swiftTime(this.now()),
      startedAt: null,
      learningRevision: null,
    };
    const inserted = this.db
      .prepare(
        'INSERT INTO audio_authorizations(id,hash,body) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING',
      )
      .run(
        input.requestId,
        hash(observedAt === undefined ? input : { input, observedAt }),
        JSON.stringify({ input, receipt, command, observedAt }),
      );
    if (inserted.changes) return receipt;
    const previous = this.authorization(input, observedAt);
    if (!previous) throw new LearningError('AUDIO_PLAYBACK_NOT_FOUND', '找不到已保存的播放请求。');
    return previous.receipt;
  }
  pendingAuthorizations() {
    const confirmed = new Set(this.raw().playbacks.map((receipt) => receipt.id));
    return this.db
      .prepare('SELECT body FROM audio_authorizations')
      .all()
      .map((row) => pendingSchema.parse(JSON.parse(bodyRow.parse(row).body)))
      .filter((item) => !confirmed.has(item.receipt.id));
  }
  confirmAuthorization(id: string, revision: number | null): MiniAudioPlaybackReceipt {
    return this.atomic((state) => {
      const row = bodyRow.parse(
        this.db.prepare('SELECT body FROM audio_authorizations WHERE id=?').get(id),
      );
      const value = pendingSchema.parse(JSON.parse(row.body));
      const previous = state.playbacks.find((item) => item.id === value.receipt.id);
      if (previous) return previous;
      this.activate(value.receipt.assetId);
      value.receipt.learningRevision = revision;
      if (value.observedAt !== undefined) {
        value.receipt.startedAt = value.observedAt;
        value.receipt.status = 'started';
      }
      state.playbacks.push(value.receipt);
      return value.receipt;
    });
  }
  playback(id: string): MiniAudioPlaybackReceipt {
    const result = this.raw().playbacks.find((item) => item.id === id);
    if (!result) throw new LearningError('AUDIO_PLAYBACK_NOT_FOUND', '播放请求尚未确认。', 404);
    return result;
  }
  replayStarted(input: { requestId: string; playbackId: string; occurredAt: number }) {
    const previous = this.previous(input.requestId, { type: 'started', ...input });
    return previous ? this.playback(previous) : null;
  }
  startPlayback(input: {
    requestId: string;
    playbackId: string;
    occurredAt: number;
  }): MiniAudioPlaybackReceipt {
    return this.atomic((state) => {
      const previous = this.previous(input.requestId, { type: 'started', ...input });
      if (previous) return this.playback(previous);
      const playback = state.playbacks.find((item) => item.id === input.playbackId);
      if (!playback) throw new LearningError('AUDIO_PLAYBACK_NOT_FOUND', '播放请求尚未确认。', 404);
      if (playback.startedAt !== null && playback.startedAt !== input.occurredAt)
        throw new LearningError('AUDIO_PLAYBACK_CONFLICT', '已经保存的播放开始时间不能改写。');
      playback.status = 'started';
      playback.startedAt = input.occurredAt;
      this.remember(input.requestId, { type: 'started', ...input }, playback.id);
      return playback;
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
