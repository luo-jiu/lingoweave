import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { MiniAudioPlayback, MiniCommand } from '@lingoweave/contracts';
import { MiniAudioStore } from './mini-audio-store.js';

test('audio recovery reads history once and returns only unconfirmed authorizations after reopening', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'lingoweave-audio-authorizations-'));
  const filename = join(directory, 'audio.sqlite');
  const now = () => new Date('2026-11-16T04:00:00Z');
  let store = new MiniAudioStore(filename, now);
  t.after(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const assetId = randomUUID(),
    visitId = randomUUID();
  const input = (): MiniAudioPlayback => ({
    requestId: randomUUID(),
    assetId,
    visitId,
    mode: 'manual',
  });
  assert.deepEqual(store.pendingAuthorizations(), []);
  const earlierInput = input();
  const command: MiniCommand = {
    requestId: randomUUID(),
    expectedRevision: 7,
    action: {
      type: 'record_exposure',
      target: 'daily',
      dayId: '2026-11-16',
      session: 'learning',
      word: { spelling: 'apple', meaning: '苹果', phonetic: '' },
      kind: 'potentialHelp',
      source: 'audio',
      audioKind: 'word',
      focusIds: [],
    },
  };
  const earlierReceipt = store.prepareAuthorization(earlierInput, command);
  // More than the public snapshot's 200 receipts: recovery must use complete history.
  for (let index = 0; index < 240; index++) {
    const historicalInput = input();
    const receipt = store.prepareAuthorization(historicalInput, null);
    store.confirmAuthorization(historicalInput.requestId, index);
    if (index === 0 || index === 239)
      store.startPlayback({
        requestId: randomUUID(),
        playbackId: receipt.id,
        occurredAt: receipt.authorizedAt + 1,
      });
  }
  const laterInput = input();
  const laterReceipt = store.prepareAuthorization(laterInput, null);
  store.close();
  store = new MiniAudioStore(filename, now);
  const before = store.snapshot();
  assert.equal(before.playbacks.length, 200);

  const prepare = DatabaseSync.prototype.prepare;
  let stateReads = 0;
  const query = t.mock.method(
    DatabaseSync.prototype,
    'prepare',
    function (this: DatabaseSync, sql: string) {
      if (/^SELECT\s+body\s+FROM\s+audio_state\b/i.test(sql)) stateReads++;
      return prepare.call(this, sql);
    },
  );
  const pending = store.pendingAuthorizations();
  query.mock.restore();
  assert.equal(stateReads, 1, 'recovery must not reload the full state per authorization');
  assert.deepEqual(pending, [
    { input: earlierInput, receipt: earlierReceipt, command },
    { input: laterInput, receipt: laterReceipt, command: null },
  ]);
  assert.deepEqual(store.snapshot(), before);

  const recovered = store.confirmAuthorization(earlierInput.requestId, 8);
  assert.deepEqual(recovered, { ...earlierReceipt, learningRevision: 8 });
  assert.deepEqual(store.confirmAuthorization(earlierInput.requestId, 9), recovered);
  assert.deepEqual(store.pendingAuthorizations(), [
    { input: laterInput, receipt: laterReceipt, command: null },
  ]);
  assert.deepEqual(store.confirmAuthorization(laterInput.requestId, null), laterReceipt);
  store.close();
  store = new MiniAudioStore(filename, now);
  assert.deepEqual(store.pendingAuthorizations(), []);
  assert.deepEqual(store.authorization(earlierInput), { receipt: recovered, command });
});
