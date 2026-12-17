import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { exampleBatchSchema } from './mini-example-model.js';

const env = z
  .object({
    LINGOWEAVE_EXAMPLE_URL: z.url(),
    LINGOWEAVE_EXAMPLE_TOKEN: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .parse(process.env);
const url = new URL(env.LINGOWEAVE_EXAMPLE_URL);
if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/submit')
  throw new Error('Only a local example batch endpoint is supported.');

const server = new McpServer({ name: 'lingoweave-examples', version: '1.0.0' });
server.registerTool(
  'learning_submit_examples',
  {
    description:
      'Save every assigned bilingual example together, with the exact zero-based word index and slot. A successful receipt ends the batch.',
    inputSchema: exampleBatchSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  async (input) => {
    try {
      const response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${env.LINGOWEAVE_EXAMPLE_TOKEN}`,
        },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(15_000),
      });
      const text = [200, 409, 422].includes(response.status)
        ? await response.text()
        : '本批任务无法保存，请停止提交。';
      return { content: [{ type: 'text' as const, text }], isError: !response.ok };
    } catch {
      return {
        content: [{ type: 'text' as const, text: '本地连接中断，请停止提交。' }],
        isError: true,
      };
    }
  },
);
await server.connect(new StdioServerTransport());
