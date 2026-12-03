'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseLaunch, verifyBuild, layerNames, layerSnapshot, layerCounter, candidateProcesses, totalPss, video } = require('./candidate.cjs');
const { startReplay, MODEL, CANDIDATE_MODEL } = require('./replay.cjs');

test('checks the exact base APK, foreground Android user, native ABI and release flag before any mutation', () => {
  const sha = 'c'.repeat(64), pkg = 'com.islemind.rsfl';
  const path = `/data/app/~~abc==/${pkg}-xY==/base.apk`;
  const responses = new Map([['getprop ro.kernel.qemu',''], ['getprop ro.boot.qemu','0'], ['am get-current-user','10'],
    [`dumpsys package ${pkg}`, '    pkgFlags=[ HAS_CODE ]\n    primaryCpuAbi=arm64-v8a'],
    [`pm path --user 10 ${pkg}`, `package:${path}`], [`sha256sum '${path}'`, `${sha}  ${path}`]]);
  const shell = s => { assert.ok(responses.has(s)); return responses.get(s); };
  assert.equal(verifyBuild(shell, sha).user, '10');
  assert.throws(() => verifyBuild(shell, '0'.repeat(64)), /hash differs/);
  responses.set(`pm path --user 10 ${pkg}`, `package:${path.replace(pkg, pkg + '.baseline')}`);
  assert.throws(() => verifyBuild(shell, sha), /one base APK/);
  responses.set(`dumpsys package ${pkg}`, 'pkgFlags=[ HAS_CODE DEBUGGABLE ]\nprimaryCpuAbi=arm64-v8a');
  assert.throws(() => verifyBuild(shell, sha), /non-debuggable/);
});

test('cold system activity times do not supply first Flutter content or usable input', () => {
  const out = 'Status: ok\nLaunchState: COLD\nActivity: com.islemind.rsfl/.MainActivity\nTotalTime: 243\nWaitTime: 250\nComplete';
  assert.deepEqual(parseLaunch(out), { androidActivityTotalMs: 243, androidWaitMs: 250, firstFlutterContentMs:null, usableInputMs:null });
  assert.throws(() => parseLaunch(out.replace('COLD', 'WARM')));
  assert.throws(() => parseLaunch(out.replace('rsfl/', 'rsfl.baseline/')));
});

test('only attributes explicit candidate content layers; ignores host window, similarly named applications and unquotable names', () => {
  const own = 'SurfaceView[com.islemind.rsfl/com.islemind.rsfl.MainActivity](BLAST)#109';
  assert.deepEqual(layerNames([own,own,'Background for '+own,own.replace('SurfaceView','ActivityRecord'),own.replace('rsfl/','rsfl.baseline/'),
    own.replace('rsfl/',"rsfl';/"),own.replace('MainActivity','MainActivitySecondary')].join('\n')), [own]);
});

test('deduplicates the ring, skips unfinished fences and pre-window idle, rejects missing overlaps or a refresh switch', () => {
  const snap = rows => layerSnapshot('16666667\n'+rows.map(p => `1 ${p} 2`).join('\n'), 60);
  const t = 10_000_000_000_000n, counter = layerCounter(snap([t]));
  counter.observe(snap([t,t+500000000n,t+516666667n,9223372036854775807n]));
  counter.observe(snap([t+516666667n,t+550000001n]));
  const result = counter.finish();
  assert.equal(result.presentIntervals, 2); assert.equal(result.presentFrames, 3);
  assert.equal(result.overOneAndHalfPeriods, 1); assert.equal(result.overOneAndHalfPercent, 50);
  assert.equal(result.deadlineMissPercent, null);
  assert.throws(() => counter.observe(snap([t+700000000n,t+800000000n])), /overlap/);
  assert.throws(() => layerSnapshot('8333333\n1 2 3', 60), /refresh rate/);
  assert.throws(() => layerCounter(snap([0,9223372036854775807n])), /No prior/);
});

test('process PSS stays confined to the current user, includes QA subprocesses and never substitutes RSS', () => {
  const ps = '10134 8937 com.islemind.rsfl\n10134 8964 com.islemind.rsfl:worker\n1010134 15321 com.islemind.rsfl';
  assert.deepEqual(candidateProcesses(() => ps,'0').map(p => p.pid), ['8937','8964']);
  assert.equal(totalPss(' TOTAL PSS:     225280  TOTAL RSS: 280650')/1024, 220);
  assert.throws(() => totalPss('TOTAL RSS: 225280'));
  assert.throws(() => candidateProcesses(() => '10000 1 other.app','0'));
});

test('uses nearest ranks, one camera-frame uncertainty, minimum trials, and keeps timeouts in the outcome', () => {
  const rows = Array.from({length:30}, (_, i) => [100, i < 28 ? 108 : i === 28 ? 110 : 114]);
  const metric = video('input',120,rows).metrics[0];
  assert.deepEqual(metric.p95IntervalMs, [75, 11*1000/120]); assert.equal(metric.status,'within-this-timing-budget');
  assert.equal(video('input',120,Array(30).fill([1,13])).metrics[0].status,'uncertain-at-camera-resolution');
  assert.equal(video('stop',120,Array(30).fill([5,25])).metrics[0].status,'over-budget');
  assert.equal(video('stop',120,[[5,8]]).metrics[0].status,'incomplete');
  assert.equal(video('cold',240,[[4,20,30],null]).metrics[1].status,'failed-trial');
  assert.throws(() => video('cold',240,[[1,90,89]]));
});

test('candidate replay advertises the shipping Rust text route and streams the same deterministic fixture without production credentials', async t => {
  const s = await startReplay({ port: 0, chunks: 2, periodMs: 5, candidate: true }); t.after(()=>s.close());
  const {data:[m]} = await (await fetch(s.origin+'/v1/models')).json();
  assert.equal(m.id,CANDIDATE_MODEL);
  assert.deepEqual(m.native_endpoints,['/v1/chat/completions']);
  assert.deepEqual(m.modalities,{input:['text'],output:['text']});
  const user = {role:'user',content:'RSFL-M5-replay'};
  const post = (id, messages = [user]) => fetch(s.origin+'/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({model:id,messages,stream:true})});
  assert.equal((await post(MODEL)).status,400);
  assert.equal((await post(m.id,[{role:'user',content:'non-fixture'},user])).status,400);
  assert.equal((await post(m.id,[{role:'user',content:'different question'}])).status,400);
  const valid = await post(m.id); assert.equal(valid.status,200);
  const body = await valid.text(); assert.match(body,/0001岛🌊文\|/); assert.match(body,/0002岛🌊文\|/); assert.match(body,/\[DONE\]/);
  const stats = await (await fetch(s.origin+'/bench/stats')).json(); assert.equal(stats.completed,1); assert.equal(stats.last.chunks,2);
});
