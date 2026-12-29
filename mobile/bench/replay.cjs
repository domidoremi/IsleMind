'use strict';
const http = require('node:http');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');

const HOST = '127.0.0.1', PORT = 45831, MODEL = 'rsfl-replay', PROVIDER = 'rsfl-bench-local';
const CANDIDATE_MODEL = 'workbuddy/rsfl-replay';
const CANDIDATE_PROMPT = 'RSFL-M5-replay';
const START = 1764547200000, CHUNKS = 1200, PERIOD_MS = 50;
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;

// Four code points of sequence and four of mixed text, including an astral character.
function delta(index) { return `${String(index + 1).padStart(4, '0')}岛🌊文|`; }

function fixture(port = PORT) {
  const messages = Array.from({ length: 1000 }, (_, i) => {
    const n = i + 1, role = i % 2 ? 'assistant' : 'user';
    const label = String(n).padStart(4, '0');
    const message = { id: `rsfl-msg-${label}`, role, status: 'done', timestamp: START + n * 1000,
      content: n % 10 === 0 ? `示例 ${label}：计算序号。\n\n\`\`\`js\nconst row = ${n};\n\`\`\``
        : n % 4 === 0 ? `笔记 ${label}。${'潮汐记录只用于比较长对话换行与滚动。'.repeat(8)}`
        : `${label} ${role === 'user' ? '请读这一段合成记录。' : '已读。海面平静 🌊。'}` };
    if (n % 14 === 0) message.citations = [{ id: `rsfl-source-${label}`, type: 'knowledge',
      title: `模拟资料 ${label}`, excerpt: '历史消息中的合成摘录，不代表已导入原文。' }];
    return message;
  });
  const exportedAt = messages.at(-1).timestamp;
  return { schema: 'islemind.portable-backup.v2', version: 2, createdAt: exportedAt,
    selection: { mode: 'selective', categories: ['providers', 'models', 'conversations'] },
    payload: { app: 'islemind', version: 2, exportedAt, settings: null, skills: [], mcpServers: [],
      context: { memories: [], documents: [], chunks: [] },
      providers: [{ id: PROVIDER, name: '本机回放（合成）', type: 'openai-compatible',
        presetId: 'custom-endpoint', wireProtocol: 'openai-compatible', enabled: true,
        baseUrl: `http://${HOST}:${port}/v1`, models: [MODEL], manualModels: [MODEL],
        modelConfigs: [{ id: MODEL, name: MODEL, provider: 'openai-compatible', contextWindow: 131072,
          maxTokens: 131072, maxOutputTokens: 16384, defaultMaxTokens: 12000 }] }],
      conversations: [{ id: 'rsfl-bench-chat', title: '回放基准：一千条合成消息',
        providerId: PROVIDER, model: MODEL, providerModelMode: 'manual', systemPrompt: '',
        temperature: 0, maxTokens: 12000, createdAt: START, updatedAt: exportedAt, messages }] } };
}

function modelProfile() {
  const { createPortableBackupEnvelope } = require('../../src/modules/data-management/application/portableBackupPolicy.ts');
  const { payload, createdAt } = fixture();
  const model = payload.providers[0].modelConfigs[0];
  model.contextWindow = model.maxTokens = 32768;
  return createPortableBackupEnvelope(payload, { mode: 'selective', categories: ['models'] }, createdAt);
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

async function body(req) {
  let size = 0;
  const parts = [];
  for await (const part of req) {
    size += part.length;
    if (size > MAX_REQUEST_BYTES) throw new Error('too_large');
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

async function startReplay({ port = PORT, chunks = CHUNKS, periodMs = PERIOD_MS, candidate = false } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !Number.isInteger(chunks) ||
      chunks < 1 || chunks > CHUNKS || !Number.isFinite(periodMs) || periodMs <= 0) throw new Error('invalid replay settings');
  const totals = { attempts: 0, started: 0, completed: 0, disconnected: 0, busy: 0, last: null };
  const model = candidate ? CANDIDATE_MODEL : MODEL;
  let known;
  if (candidate) {
    known = { user: new Set([CANDIDATE_PROMPT]), assistant: new Set([Array.from({ length: chunks }, (_, i) => delta(i)).join('')]) };
    for (const m of fixture().payload.conversations[0].messages) known[m.role].add(m.content);
  }
  let active = false;
  const server = http.createServer({ requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 8192 }, async (req, res) => {
    const chat = req.method === 'POST' && req.url === '/v1/chat/completions';
    if (chat) totals.attempts++;
    if (req.headers.host !== `${HOST}:${server.address().port}` || req.headers.origin !== undefined) {
      return json(res, 403, { error: 'loopback_clients_only' });
    }
    if (req.headers.authorization && (candidate || req.headers.authorization !== 'Bearer rsfl-local-only')) {
      return json(res, 403, { error: 'do_not_use_credentials' });
    }
    if (req.method === 'GET' && req.url === '/v1/models') return json(res, 200,
      { object: 'list', data: [{ id: model, object: 'model', owned_by: 'local-fixture', context_window: 131072, max_output_tokens: 16384,
        ...(candidate ? { native_endpoints: ['/v1/chat/completions'], modalities: { input: ['text'], output: ['text'] } } : {}) }] });
    if (req.method === 'GET' && req.url === '/bench/stats') return json(res, 200, { ...totals, active });
    if (!chat) return json(res, 404, { error: 'unknown_route' });
    if (Number(req.headers['content-length']) > MAX_REQUEST_BYTES) return json(res, 413, { error: 'too_large' });
    let input;
    try { input = await body(req); } catch (error) {
      if (!res.destroyed) json(res, error.message === 'too_large' ? 413 : 400, { error: 'invalid_request' });
      return;
    }
    if (input?.model !== model || !Array.isArray(input.messages)) return json(res, 400, { error: 'invalid_model_or_messages' });
    if (candidate && (input.messages.at(-1)?.content !== CANDIDATE_PROMPT || input.messages.at(-1)?.role !== 'user' ||
        !input.messages.every(m => (m?.role === 'user' || m?.role === 'assistant') && Object.keys(m).length === 2 && known[m.role].has(m.content)))) {
      return json(res, 400, { error: 'synthetic_fixture_only' });
    }
    if (input.stream !== true) return json(res, 200, { id: 'rsfl-probe', object: 'chat.completion', model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] });
    if (active) { totals.busy++; return json(res, 429, { error: 'one_stream_at_a_time' }); }
    const inputMessages = input.messages.length;
    active = true; totals.started++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
    res.flushHeaders();
    const start = performance.now();
    let sent = 0, previous = start, maxGapMs = 0, maxLateMs = 0, timer, settled = false;
    const settle = completed => {
      if (settled) return;
      settled = true; active = false; clearTimeout(timer);
      if (completed) totals.completed++; else totals.disconnected++;
      totals.last = { inputMessages, chunks: sent, elapsedMs: Math.round(performance.now() - start),
        maxGapMs: Math.round(maxGapMs), maxLateMs: Math.round(maxLateMs), completed };
    };
    res.once('finish', () => settle(true));
    res.once('close', () => settle(false));
    res.once('error', () => settle(false));
    res.setTimeout(10000, () => res.destroy());
    function packet(content, finish_reason) {
      const value = { id: 'rsfl-stream', object: 'chat.completion.chunk', model,
        choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason }] };
      return `data: ${JSON.stringify(value)}\n\n`;
    }
    function schedule() {
      if (settled || res.destroyed) return;
      const target = start + (sent + 1) * periodMs;
      timer = setTimeout(() => {
        const now = performance.now();
        maxGapMs = Math.max(maxGapMs, now - previous); maxLateMs = Math.max(maxLateMs, now - target); previous = now;
        const ready = res.write(packet(delta(sent++), null));
        if (sent === chunks) res.end(packet(null, 'stop') + 'data: [DONE]\n\n');
        else if (ready) schedule(); else res.once('drain', schedule);
      }, Math.max(1, target - performance.now()));
    }
    schedule();
  });
  server.maxConnections = 8;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, HOST, resolve); });
  return { origin: `http://${HOST}:${server.address().port}`, close: () => new Promise((resolve, reject) => {
    server.close(err => err ? reject(err) : resolve()); server.closeAllConnections();
  }) };
}

// The legacy exporter may include other QA conversations; only inspect the known synthetic chat.
function verifyExport(doc) {
  function check(ok, why) { if (!ok) throw new Error(why); } // Never include exported text or IDs in diagnostics.
  const original = fixture().payload.conversations[0];
  const { payload, selection } = doc ?? {};
  check(doc?.schema === 'islemind.portable-backup.v2' && doc.version === 2 &&
    payload?.app === 'islemind' && payload.version === 2 && Array.isArray(payload.conversations), 'Expected an IsleMind v2 conversation export.');
  check(selection?.mode === 'selective' && Array.isArray(selection.categories) && selection.categories.length === 1 &&
    selection.categories[0] === 'conversations' && Array.isArray(payload.providers) && !payload.providers.length,
  'Export only conversations from the isolated QA app.');
  const matches = payload.conversations.filter(c => c?.id === original.id);
  check(matches.length === 1, 'Expected exactly one matching synthetic conversation.');
  const [chat] = matches, { messages } = chat;
  check(chat.providerId === original.providerId && chat.model === original.model &&
    chat.providerModelMode === original.providerModelMode, 'Conversation binding changed.');
  check(Array.isArray(messages) && messages.length === original.messages.length + 2, 'Expected 1,000 original messages and one exchange.');
  check(messages.every(m => typeof m?.id === 'string' && m.id.length > 0) &&
    new Set(messages.map(m => m.id)).size === messages.length, 'Missing or duplicate message ID.');
  for (const [i, ref] of original.messages.entries()) {
    const m = messages[i], citations = m.citations ?? [], expected = ref.citations ?? [];
    check(m.id === ref.id && m.role === ref.role && m.status === ref.status && m.timestamp === ref.timestamp &&
      m.content === ref.content && (m.responseText ?? m.content) === ref.content &&
      Array.isArray(citations) && citations.length === expected.length &&
      expected.every((c, n) => ['id', 'type', 'title', 'excerpt'].every(key => c[key] === citations[n]?.[key])),
    `Original message ${i + 1} changed or moved.`);
  }
  const [user, assistant] = messages.slice(-2);
  check(user.role === 'user' && user.status === 'done' && user.content === 'RSFL-M0-replay', 'Missing completed fixed QA prompt.');
  check(assistant.role === 'assistant' && assistant.status === 'done', 'Assistant turn did not finish.');
  check(assistant.providerId === chat.providerId && assistant.model === chat.model, 'Assistant binding changed.');
  const answer = Array.from({ length: CHUNKS }, (_, i) => delta(i)).join('');
  check(assistant.content === answer && assistant.responseText === answer, 'Saved reply does not match all 1,200 blocks in order.');
  return { originalMessages: original.messages.length, totalMessages: messages.length, replyCodePoints: [...answer].length,
    replySha256: createHash('sha256').update(assistant.content).digest('hex') };
}

function readQaExport(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { throw new Error('Cannot read the specified QA export file.'); }
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('Expected a QA export file no larger than 16 MiB.');
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file))); }
  catch { throw new Error('Cannot read the QA export as UTF-8 JSON.'); }
}

async function cli(args) {
  const [cmd, ...rest] = args;
  if ((cmd === 'fixture' || cmd === 'model-profile') && rest.length === 1) {
    const doc = cmd === 'fixture' ? fixture() : modelProfile();
    fs.writeFileSync(rest[0], JSON.stringify(doc) + '\n', { flag: 'wx', encoding: 'utf8' }); return;
  }
  if ((cmd === 'serve' || cmd === 'serve-candidate') && !rest.length) {
    const candidate = cmd === 'serve-candidate';
    const service = await startReplay({ candidate });
    console.log(`模型: ${candidate ? CANDIDATE_MODEL : MODEL}，端点: ${service.origin}/v1；汇总: ${service.origin}/bench/stats`);
    return;
  }
  if (cmd === 'verify-export' && rest.length === 1) {
    console.log(JSON.stringify(verifyExport(readQaExport(rest[0])))); return;
  }
  throw new Error('usage: node replay.cjs fixture <new-file.json> | model-profile <new-file.json> | serve | serve-candidate | verify-export <qa-export.json>');
}
module.exports = { fixture, delta, startReplay, verifyExport, CHUNKS, PERIOD_MS, MODEL, CANDIDATE_MODEL };
if (require.main === module) cli(process.argv.slice(2)).catch(err => { console.error(err.message); process.exitCode = 1; });
