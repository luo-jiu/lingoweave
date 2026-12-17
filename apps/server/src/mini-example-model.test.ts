import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CodexBridge, type PrepareOptions } from './codex/bridge.js';
import { ExampleBatchCorrection, generateExampleBatch } from './mini-example-model.js';

const input = {
  cwd: process.cwd(),
  model: 'gpt-6.3-astra',
  effort: 'high',
  prompt: 'Prepare the assigned examples.',
  signal: new AbortController().signal,
};
const example = { index: 0, slot: 'base', english: 'I like apples.', chinese: '我喜欢苹果。' };

async function submit(
  options: PrepareOptions,
  body: unknown,
  token = options.mcp.env.LINGOWEAVE_EXAMPLE_TOKEN,
) {
  const url = options.mcp.env.LINGOWEAVE_EXAMPLE_URL;
  assert.ok(url);
  return fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('example generator scopes a real MCP tool to one accepted batch even if the final turn fails', async (t) => {
  const attempts: unknown[] = [];
  const results: unknown[] = [];
  const batch = {
    items: Array.from({ length: 60 }, (_, i) => ({
      ...example,
      index: Math.floor(i / 3),
      slot: ['base', 'usage', 'extension'][i % 3],
    })),
  };
  t.mock.method(CodexBridge.prototype, 'prepare', async (options: PrepareOptions) => {
    assert.equal(options.model, input.model);
    assert.equal(options.effort, input.effort);
    assert.equal(options.prompt, input.prompt);
    assert.equal(options.retryAuthInJob, true);
    assert.deepEqual(options.tools, ['learning_submit_examples']);
    const client = new Client({ name: 'example-batch-test', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ ...options.mcp, stderr: 'pipe' }));
      assert.deepEqual(
        (await client.listTools()).tools.map((tool) => tool.name),
        options.tools,
      );
      const commit = (items: unknown[]) =>
        client.callTool({ name: 'learning_submit_examples', arguments: { items } });
      assert.equal((await commit([])).isError, true);
      assert.equal((await commit([...batch.items, example])).isError, true);
      const correction = await commit([example]);
      assert.equal(correction.isError, true);
      assert.match(JSON.stringify(correction.content), /缺少其他例句/);
      results.push((await commit(batch.items)).isError);
      results.push((await commit([example])).isError);
    } finally {
      await client.close();
    }
    throw new Error('The final turn lost its connection.');
  });
  await generateExampleBatch({
    ...input,
    accept(value) {
      attempts.push(value);
      if (attempts.length === 1) throw new ExampleBatchCorrection('缺少其他例句');
    },
  });
  assert.deepEqual(attempts, [{ items: [example] }, batch]);
  assert.deepEqual(results, [false, true]);
});

test('only authenticated valid input reaches the callback and private failures stop further writes', async (t) => {
  let writes = 0;
  const replies: number[] = [];
  const payload = { items: [example] };
  t.mock.method(CodexBridge.prototype, 'prepare', async (options: PrepareOptions) => {
    replies.push((await submit(options, payload, 'wrong-token')).status);
    replies.push((await submit(options, { items: [{ ...example, index: -1 }] })).status);
    replies.push((await submit(options, { ...payload, unrelated: true })).status);
    const failure = await submit(options, payload);
    if (!(await failure.text()).includes('private')) replies.push(failure.status);
    replies.push((await submit(options, payload)).status);
    throw new Error('Late turn failure');
  });
  await assert.rejects(
    generateExampleBatch({
      ...input,
      accept() {
        writes++;
        throw new Error('private storage details');
      },
    }),
    { message: '本批例句保存失败。' },
  );
  assert.equal(writes, 1);
  assert.deepEqual(replies, [401, 400, 400, 500, 410]);
});

test('text alone cannot complete generation', async (t) => {
  t.mock.method(CodexBridge.prototype, 'prepare', async (options: PrepareOptions) => {
    options.onText('已保存');
    return { threadId: 'test', model: input.model };
  });
  await assert.rejects(
    generateExampleBatch({ ...input, accept: () => assert.fail() }),
    /模型未提交有效例句/,
  );
});

test('cancellation closes the submission window even when the model reports success', async (t) => {
  const controller = new AbortController();
  let writes = 0;
  t.mock.method(CodexBridge.prototype, 'prepare', async (options: PrepareOptions) => {
    options.onText('已保存');
    controller.abort();
    assert.equal((await submit(options, { items: [example] })).status, 410);
    return { threadId: 'test', model: input.model };
  });
  const args = {
    ...input,
    signal: controller.signal,
    accept: () => {
      writes++;
    },
  };
  await assert.rejects(generateExampleBatch(args), { code: 'CODEX_CANCELLED' });
  await assert.rejects(generateExampleBatch(args), { code: 'CODEX_CANCELLED' });
  assert.equal(writes, 0);
});
