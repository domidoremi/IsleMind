'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createPortableBackupEnvelope, migratePortableBackup, planPortableBackupRestore } = require('../../src/modules/data-management/application/portableBackupPolicy.ts');
const { fixture, delta, startReplay, verifyExport, MODEL, PERIOD_MS, CHUNKS } = require('./replay.cjs');

function post(origin, stream, headers = {}) {
  return fetch(`${origin}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'system', content: '只用合成输入' }, { role: 'user', content: '请回放' }], stream }) });
}
function stats(origin) { return fetch(`${origin}/bench/stats`).then(r => r.json()); }

test('legacy selective backup reader keeps all 1,000 ordered messages and a local model', () => {
  const file = JSON.stringify(fixture());
  assert.equal(createHash('sha256').update(file + '\n').digest('hex'), 'fa6b7980c5c1d85fd294e80d367ed258e790de4e6c288f4e98781f57bd39a5de');
  const backup = migratePortableBackup(JSON.parse(file));
  assert.ok(backup);
  const plan = planPortableBackupRestore({ backup });
  assert.deepEqual(backup.selection.categories, ['providers', 'models', 'conversations']);
  assert.equal(plan.secretsIncluded, false);
  assert.equal(plan.counts.conversations, 1);
  const [chat] = backup.payload.conversations;
  const [provider] = backup.payload.providers;
  assert.equal(provider.id, chat.providerId);
  assert.ok(provider.models.includes(chat.model));
  assert.equal(new URL(provider.baseUrl).hostname, '127.0.0.1');
  assert.doesNotMatch(file, /"(?:apiKey|authorization|credentialGroups)"/i);
  assert.equal(chat.messages.length, 1000);
  assert.equal(new Set(chat.messages.map(m => m.id)).size, 1000);
  assert.ok(chat.messages.every((m, i) => m.role === (i % 2 ? 'assistant' : 'user') && m.status === 'done' &&
    m.content.length > 0 && Number.isSafeInteger(m.timestamp) && (!i || m.timestamp > chat.messages[i - 1].timestamp)));
  assert.ok(chat.messages.some(m => m.citations?.length));
  assert.ok(chat.messages.some(m => m.content.includes('```js')));
});

test('model-profile CLI creates a models-only 32K update for the existing QA provider without changing the historical fixture', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsfl-model-'));
  const file = path.join(dir, '32k.json');
  t.after(() => { if (fs.existsSync(file)) fs.unlinkSync(file); fs.rmdirSync(dir); });
  const run = () => spawnSync(process.execPath, [path.join(__dirname, 'replay.cjs'), 'model-profile', file], { encoding: 'utf8' });
  const result = run(); assert.equal(result.status, 0, result.stderr);
  const text = fs.readFileSync(file, 'utf8'), doc = migratePortableBackup(JSON.parse(text));
  assert.deepEqual(doc.selection, { mode: 'selective', categories: ['models'] });
  assert.deepEqual(doc.payload.conversations, []); assert.equal(doc.payload.settings, null);
  assert.equal(doc.payload.providers.length, 1);
  const [provider] = doc.payload.providers, [original] = fixture().payload.providers;
  assert.equal(provider.id, original.id); assert.deepEqual(provider.models, [MODEL]);
  assert.deepEqual(provider.modelConfigs, [{ ...original.modelConfigs[0], contextWindow: 32768, maxTokens: 32768 }]);
  assert.equal(provider.modelConfigs[0].maxOutputTokens, 16384); assert.equal(provider.modelConfigs[0].defaultMaxTokens, 12000);
  assert.ok(!provider.apiKey && !provider.credentialGroups && !provider.baseUrl);
  assert.equal(original.modelConfigs[0].contextWindow, 131072); assert.equal(original.modelConfigs[0].maxTokens, 131072);
  assert.notEqual(run().status, 0); assert.equal(fs.readFileSync(file, 'utf8'), text);
});

function completedQaExport() {
  const { payload } = fixture(), chat = payload.conversations[0];
  const answer = Array.from({ length: CHUNKS }, (_, i) => delta(i)).join('');
  chat.messages.push({ id: 'qa-question', role: 'user', status: 'done', content: 'RSFL-M0-replay' },
    { id: 'qa-answer', role: 'assistant', status: 'done', providerId: chat.providerId, model: chat.model,
      content: answer, responseText: answer });
  return createPortableBackupEnvelope(payload, { mode: 'selective', categories: ['conversations'] }, payload.exportedAt);
}

test('verify-export reads an explicit legacy conversations-only export, never a nearby file or raw text', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsfl-verify-'));
  const file = path.join(dir, 'qa.json');
  t.after(() => { if (fs.existsSync(file)) fs.unlinkSync(file); fs.rmdirSync(dir); });
  const run = input => spawnSync(process.execPath, [path.join(__dirname, 'replay.cjs'), 'verify-export', input], { encoding: 'utf8' });
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify(completedQaExport()), 'utf8');
  const good = run(file);
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(JSON.parse(good.stdout), { originalMessages: 1000, totalMessages: 1002, replyCodePoints: 9600,
    replySha256: 'af56c5e7039291c944f73bb2946447a91f82644dbbb8f6de933f4004667305c1' });
  const missing = run(path.join(dir, 'not-exported.json'));
  assert.equal(missing.status, 1); assert.equal(missing.stdout, ''); assert.match(missing.stderr, /specified QA export/);
  fs.writeFileSync(file, '{"private-sentinel":private-sentinel}', 'utf8');
  const invalid = run(file);
  assert.equal(invalid.status, 1); assert.equal(invalid.stdout, ''); assert.doesNotMatch(invalid.stderr, /private-sentinel/);
});

test('verify-export detects an equal-length middle-block corruption in either persisted reply field', () => {
  for (const field of ['content', 'responseText']) {
    const doc = completedQaExport(), reply = doc.payload.conversations[0].messages.at(-1);
    reply[field] = reply[field].replace(delta(599), delta(600));
    assert.throws(() => verifyExport(doc), /1,200 blocks in order/);
  }
});

test('verify-export rejects a broader selection, lost citation, changed binding, wrong prompt or unfinished turn', () => {
  const doc = completedQaExport(), chat = doc.payload.conversations[0];
  for (const [object, key, change, reason] of [
    [doc.selection, 'categories', ['providers', 'conversations'], /only conversations/],
    [chat.messages[13], 'citations', [], /Original message 14/],
    [chat, 'model', 'different-model', /Conversation binding/],
    [chat.messages.at(-1), 'providerId', null, /Assistant binding/],
    [chat.messages.at(-2), 'content', 'different question', /fixed QA prompt/],
    [chat.messages.at(-1), 'status', 'streaming', /did not finish/],
  ]) {
    const previous = object[key]; object[key] = change;
    assert.throws(() => verifyExport(doc), reason); object[key] = previous;
  }
});

test('release load is a minute of individually identifiable, eight-code-point chunks', () => {
  assert.equal(CHUNKS, 1200); assert.equal(PERIOD_MS, 50); assert.equal(CHUNKS * PERIOD_MS, 60000);
  const all = Array.from({ length: CHUNKS }, (_, i) => delta(i));
  assert.equal(new Set(all).size, CHUNKS);
  assert.ok(all.every(x => [...x].length === 8 && x.includes('岛') && x.includes('🌊')));
  assert.equal(all[0], '0001岛🌊文|'); assert.equal(all.at(-1), '1200岛🌊文|');
});

test('actual loopback HTTP: discovery, ordered UTF-8 SSE, stop marker and aggregate stats', async t => {
  const service = await startReplay({ port: 0, chunks: 4, periodMs: 10 }); t.after(() => service.close());
  const { origin } = service;
  assert.equal(new URL(origin).hostname, '127.0.0.1');
  assert.equal((await (await fetch(origin + '/v1/models')).json()).data[0].id, MODEL);
  assert.equal((await post(origin, false)).status, 200);
  assert.equal((await post(origin, true, { Origin: 'https://invalid.example' })).status, 403);
  assert.equal((await post(origin, true, { Authorization: 'Bearer not-a-benchmark-marker' })).status, 403);
  const beforeStream = await stats(origin);
  assert.equal(beforeStream.attempts, 3); assert.equal(beforeStream.started, 0); assert.equal(beforeStream.last, null);
  const res = await post(origin, true);
  assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const decoder = new TextDecoder('utf-8', { fatal: true }); let text = '';
  for await (const bytes of res.body) {
    // Transport boundaries need not coincide with Unicode characters (or with SSE events).
    for (const b of bytes) text += decoder.decode(Uint8Array.of(b), { stream: true });
  }
  text += decoder.decode();
  const packets = text.trimEnd().split('\n\n').map(frame => { assert.ok(frame.startsWith('data: ')); return frame.slice(6); });
  assert.equal(packets.pop(), '[DONE]');
  const choices = packets.map(frame => JSON.parse(frame).choices[0]);
  assert.equal(choices.pop().finish_reason, 'stop');
  assert.deepEqual(choices.map(c => c.delta.content), ['0001岛🌊文|', '0002岛🌊文|', '0003岛🌊文|', '0004岛🌊文|']);
  const tally = await stats(origin);
  assert.equal(tally.attempts, 4); assert.equal(tally.started, 1);
  assert.equal(tally.completed, 1); assert.equal(tally.disconnected, 0); assert.equal(tally.active, false);
  assert.equal(tally.last.inputMessages, 2); assert.equal(tally.last.chunks, 4); assert.ok(tally.last.elapsedMs >= 25);
  assert.doesNotMatch(JSON.stringify(tally), /只用合成输入|请回放|Bearer|岛|messages/);
});

test('actual client socket disconnect releases the one-stream slot and stops the timer', async t => {
  const service = await startReplay({ port: 0, chunks: 1200, periodMs: 10 }); t.after(() => service.close());
  const { origin } = service;
  const req = http.request(origin + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
  const first = new Promise((resolve, reject) => {
    req.once('error', reject); req.once('response', res => { res.once('error', () => {}); res.once('data', resolve); });
  });
  req.end(JSON.stringify({ model: MODEL, stream: true, messages: [] }));
  await first;
  assert.equal((await post(origin, true)).status, 429);
  req.destroy();
  let tally = await stats(origin);
  for (let i = 0; tally.active && i < 20; i++) { await delay(10); tally = await stats(origin); }
  assert.equal(tally.active, false); assert.equal(tally.completed, 0); assert.equal(tally.disconnected, 1);
  assert.equal(tally.last.inputMessages, 0); assert.equal(tally.busy, 1); assert.ok(tally.last.chunks >= 1 && tally.last.chunks < 1200);
  const reopened = await post(origin, true); assert.equal(reopened.status, 200); await reopened.body.cancel();
});
