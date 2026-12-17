import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';

const [action = 'status', deckId, ...extra] = process.argv.slice(2);
if (
  extra.length ||
  !['start', 'status', 'stop'].includes(action) ||
  (action === 'start' ? !deckId : deckId !== undefined)
)
  throw new Error('用法 node scripts/mini-examples.mjs [status | start <当前词书等级 ID> | stop]');
const profile =
  process.env.LINGOWEAVE_DESKTOP_DIR ||
  join(homedir(), 'Library', 'Application Support', 'com.lingoweave.desktop');
const port = Number(process.env.LINGOWEAVE_DESKTOP_PORT ?? '4313');
if (!isAbsolute(profile) || !Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error('本机服务配置错误。');
const token = (await readFile(join(profile, 'service', 'token'), 'utf8')).trim();
if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('本机服务身份无效。');
const response = await fetch(`http://127.0.0.1:${port}/api/mini/examples/batch`, {
  method: action === 'status' ? 'GET' : 'POST',
  headers: {
    authorization: 'Bearer ' + token,
    ...(action === 'status' ? {} : { 'content-type': 'application/json' }),
  },
  redirect: 'error',
  signal: AbortSignal.timeout(30000),
  body: action === 'status' ? undefined : JSON.stringify({ action, deckId }),
});
const result = await response.json();
if (!response.ok) throw new Error(result.error?.message ?? '无法读取批量准备任务。');
const { job } = result;
if (!job) console.log('当前没有批量准备任务。');
else {
  const label = { running: '准备中', stopped: '已停止', completed: '已完成', incomplete: '有缺项' }[
    job.status
  ];
  console.log(
    `${label} · ${job.deckId} · ${job.words} 词（已学 ${job.studiedWords}）· 例句难度 ${job.level} · ${job.model} ${job.effort}`,
  );
  console.log(
    `例句 ${job.sentencesReady}/${job.sentencesTotal} · 已核验音频 ${job.audioReady}/${job.audioTotal} · 失败 ${job.failedBatches} 批例句、${job.failedAudio} 条音频`,
  );
  if (job.message) console.log(job.message);
}
