'use strict';
// Candidate-only diagnostics. No installation, screen scraping, text injection, settings writes or global resets.
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const path = require('node:path');
const deadline = require('./deadline-probe.cjs');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const PKG = 'com.islemind.rsfl', ACT = `${PKG}/.MainActivity`;
const requireThat = (ok, reason) => { if (!ok) throw Error(reason); };
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1];

function adbShell(serial) {
  requireThat(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(serial ?? ''), 'Set RSFL_QA_SERIAL to the intended physical QA device.');
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  requireThat(sdk && path.isAbsolute(sdk), 'Set ANDROID_HOME to the installed Android SDK.');
  const exe = path.join(sdk,'platform-tools',process.platform === 'win32' ? 'adb.exe' : 'adb');
  return command => {
    const r = spawnSync(exe, ['-s', serial, 'shell', command], { encoding: 'utf8', timeout: 15000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    requireThat(!r.error && r.status === 0, 'Scoped adb command unavailable, denied or timed out; round not verified.');
    return r.stdout.trim();
  };
}
function verifyBuild(shell, sha) {
  requireThat(/^[0-9a-f]{64}$/i.test(sha ?? ''), 'Set RSFL_RELEASE_SHA256 from the intended ARM64 release APK.');
  requireThat(!['1', 'true'].includes(shell('getprop ro.kernel.qemu')) && !['1', 'true'].includes(shell('getprop ro.boot.qemu')), 'A physical device is required.');
  const user = shell('am get-current-user');
  requireThat(/^\d{1,6}$/.test(user), 'Cannot identify foreground Android user.');
  const info = shell(`dumpsys package ${PKG}`);
  const flags = info.match(/^\s*(?:pkgFlags|flags)=\[\s*([^\]\r\n]+)\]/m)?.[1];
  requireThat(flags && !flags.trim().split(/\s+/).includes('DEBUGGABLE') && /\bprimaryCpuAbi=arm64-v8a\b/.test(info), 'Installed candidate must be a non-debuggable ARM64 package.');
  const path = shell(`pm path --user ${user} ${PKG}`);
  const base = /^package:(\/data\/app\/(?:~~[A-Za-z0-9_+=-]+\/)?com\.islemind\.rsfl-[A-Za-z0-9_+=-]+\/base\.apk)$/.exec(path)?.[1];
  requireThat(base, 'Expected one base APK for the exact candidate in the current Android user.');
  const digest = shell(`sha256sum '${base}'`).split(/\s+/)[0];
  requireThat(digest.toLowerCase() === sha.toLowerCase(), 'Installed APK hash differs from the intended candidate.');
  return { user, package: PKG, sha256: sha.toLowerCase() };
}
function parseLaunch(out) {
  const field = k => out.match(new RegExp(`^${k}:\\s*([^\\r\\n]+)$`, 'm'))?.[1].trim();
  const duration = k => { const n = field(k); requireThat(/^\d+$/.test(n ?? ''), 'Missing Android launch time.'); return Number(n); };
  requireThat(field('Status') === 'ok' && field('LaunchState') === 'COLD' && [ACT, `${PKG}/${PKG}.MainActivity`].includes(field('Activity')), 'Expected a cold launch of the candidate activity.');
  return { androidActivityTotalMs: duration('TotalTime'), androidWaitMs: duration('WaitTime'), firstFlutterContentMs: null, usableInputMs: null };
}
function layerNames(out) {
  return [...new Set(out.split(/\r?\n/).map(s => s.trim()).filter(s =>
    s.length <= 240 && /^[\w .:@()[\]#/-]+$/.test(s) && /SurfaceView/.test(s) && !/\b(?:Background|Dim|Snapshot|Splash)\b/i.test(s) &&
    /(?:^|[^a-zA-Z0-9_.])com\.islemind\.rsfl\/(?:com\.islemind\.rsfl)?\.MainActivity(?:$|[^a-zA-Z0-9_.])/.test(s)))];
}
const layerKey = name => createHash('sha256').update(name).digest('hex').slice(0, 12);
function layerSnapshot(out, hz) {
  const [periodLine, ...rows] = out.trim().split(/\r?\n/);
  requireThat(/^\d{6,9}$/.test(periodLine), 'Layer does not provide a refresh period.');
  const period = BigInt(periodLine);
  requireThat(Math.abs(1e9 / Number(period) - hz) < 1, 'Reported refresh rate changed or differs from the selected rate.');
  const points = [];
  for (const row of rows) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(row);
    requireThat(match, 'Unknown SurfaceFlinger timestamp format.');
    const actual = BigInt(match[2]);
    if (actual > 0n && actual < 9223372036854775807n) points.push(actual);
  }
  return { period, points: [...new Set(points)].sort((a, b) => a < b ? -1 : a > b ? 1 : 0) };
}
function layerCounter(baseline) {
  requireThat(baseline.points.length, 'No prior presentation on this layer; show the candidate chat and move it first.');
  let last = baseline.points.at(-1), first, count = 0, long = 0;
  const ms = [], perSecond = [];
  return {
    observe(sample) {
      requireThat(sample.points.includes(last), 'No overlap in layer timestamps: ring lost, layer recreated, or unsupported. Discard the round.');
      for (const current of sample.points.filter(p => p > last)) {
        if (first !== undefined) {
          const delta = current - last;
          ms.push(Number(delta) / 1e6);
          if (2n * delta > 3n * sample.period) long++;
        } else first = current; // never count the pre-round idle interval
        const bucket = Number((current - first) / 1_000_000_000n);
        requireThat(bucket < 120, 'Unsupported present-time span.');
        perSecond[bucket] = (perSecond[bucket] ?? 0) + 1; count++; last = current;
      }
    },
    finish() {
      requireThat(ms.length > 0, 'No new content presentation intervals; not verified.');
      return { presentFrames: count, presentIntervals: ms.length, overOneAndHalfPeriods: long,
        overOneAndHalfPercent: 100 * long / ms.length, intervalP50Ms: percentile(ms, .50), intervalP95Ms: percentile(ms, .95),
        observedSpanMs: Number(last - first) / 1e6, framesPerSecondFromFirstPresent: Array.from(perSecond, v => v ?? 0),
        deadlineMissPercent: null };
    },
  };
}
async function frameWindow(shell, layerId, hz) {
  const list = layerNames(shell(`dumpsys SurfaceFlinger --list | grep -F '${PKG}/'`));
  // Layer names are never used as shell text before exact package filtering + character validation.
  const options = list.filter(s => layerKey(s) === layerId);
  requireThat(options.length === 1, 'Select exactly one live candidate SurfaceView key from the layers command.');
  const read = () => layerSnapshot(shell(`dumpsys SurfaceFlinger --latency '${options[0]}'`), hz);
  const counter = layerCounter(read()), start = performance.now();
  process.stderr.write('START: perform the fixed 60-second action now.\n');
  while (performance.now() - start < 60000) { await delay(400); counter.observe(read()); }
  return { layer: options[0], targetHz: hz, hostWindowMs: Math.round(performance.now() - start), ...counter.finish() };
}
function candidateProcesses(shell, user) {
  const rows = shell("ps -A -o UID,PID,NAME | grep -E 'com[.]islemind[.]rsfl(:[A-Za-z0-9_.-]+)?$'");
  const result = [];
  for (const row of rows.split(/\r?\n/)) {
    const m = /^\s*(\d+|u\d+_[ai]\d+)\s+(\d+)\s+(com\.islemind\.rsfl(?::[A-Za-z0-9_.-]+)?)$/.exec(row);
    requireThat(m, 'Cannot safely attribute the Android process to a user.');
    const owner = m[1].includes('_') ? Number(m[1].match(/^u(\d+)_/)[1]) : Math.floor(Number(m[1]) / 100000);
    if (owner === Number(user)) result.push({ name: m[3], pid: m[2] });
  }
  requireThat(result.some(p => p.name === PKG), 'Candidate main process is not running for the selected user.');
  return result.sort((a, b) => a.name.localeCompare(b.name));
}
function totalPss(out) {
  const matches = [...out.matchAll(/\bTOTAL PSS:\s*(\d+)\b/g)];
  requireThat(matches.length === 1 && Number(matches[0][1]) > 0, 'Unrecognized process TOTAL PSS (KiB); not verified.');
  return Number(matches[0][1]);
}
async function memoryWindow(shell, user, mode) {
  if (mode === 'steady') await delay(30000);
  const processes = candidateProcesses(shell, user), start = performance.now(), samples = [];
  if (mode === 'peak') process.stderr.write('START: begin the separate 60-second memory workload.\n');
  let missed = false;
  for (let i = 0; i < (mode === 'steady' ? 1 : 60); i++) {
    const now = performance.now() - start;
    if (now >= (i + 1) * 1000) { missed = true; break; }
    const current = candidateProcesses(shell, user);
    requireThat(JSON.stringify(current) === JSON.stringify(processes), 'Candidate process set changed.');
    const pssKiB = current.reduce((n, p) => n + totalPss(shell(`dumpsys meminfo ${p.pid}`)), 0);
    samples.push({ atMs: Math.round(now), sumMiB: pssKiB / 1024 });
    if (mode === 'peak' && i < 59) await delay(Math.max(0, (i + 1) * 1000 - (performance.now() - start)));
  }
  requireThat(JSON.stringify(candidateProcesses(shell, user)) === JSON.stringify(processes), 'Candidate process set changed.');
  return { mode, processCount: processes.length, samples, missedSample: missed, sampledMaxMiB: samples.length ? Math.max(...samples.map(v => v.sumMiB)) : null };
}
// Rows are fixed-rate camera frame indexes. The same recording must show the
// physical input and the visible outcome. One-frame bounds avoid claiming false precision.
const specs = { input: [['inputEcho', 100]], stop: [['visibleStopFeedback', 150]], cold: [['firstChatContent', 1500], ['usableEcho', 2500]] };
function video(scenario, fps, rows) {
  requireThat(Object.hasOwn(specs, scenario) && Number.isFinite(fps) && fps >= 120 && fps <= 2000 &&
    Array.isArray(rows) && rows.length > 0 && rows.length <= 30, 'Use cold/input/stop, actual capture fps (120–2000), and up to 30 numbered trials.');
  const spec = specs[scenario], good = rows.filter(r => r !== null);
  for (const row of good) requireThat(Array.isArray(row) && row.length === spec.length + 1 &&
    row.every((n, i) => Number.isSafeInteger(n) && n >= 0 && (!i || n >= row[i - 1])), 'Invalid frame indexes/order; use null for a failed trial.');
  const metrics = spec.map(([name, budgetMs], i) => {
    const frames = good.map(r => r[i + 1] - r[0]);
    if (!frames.length) return { name, budgetMs, status: 'failed-trial' };
    const bands = p => { const f = percentile(frames, p); return [Math.max(0, f - 1) * 1000 / fps, (f + 1) * 1000 / fps]; };
    const p95 = bands(.95);
    const status = rows.length !== good.length ? 'failed-trial' : rows.length < 30 ? 'incomplete' :
      p95[1] <= budgetMs ? 'within-this-timing-budget' : p95[0] > budgetMs ? 'over-budget' : 'uncertain-at-camera-resolution';
    return { name, budgetMs, p50IntervalMs: bands(.5), p95IntervalMs: p95, status };
  });
  return { scenario, fps, trials: rows.length, failed: rows.length - good.length, metrics };
}
async function main(args, env) {
  const [action, ...rest] = args;
  if (action === 'video') {
    requireThat(rest.length === 2 && !process.stdin.isTTY, 'Pipe JSON frame-index rows to: video cold|input|stop <actual-fps>');
    let text = ''; for await (const chunk of process.stdin) { text += chunk; requireThat(text.length < 8192, 'Input too large.'); }
    return video(rest[0], Number(rest[1]), JSON.parse(text));
  }
  const actions = ['identify', 'prepare-cold', 'cold-proxy', 'layers', 'present', 'memory', 'deadline-probe'];
  requireThat(actions.includes(action) && rest[0] === '--synthetic-only' &&
    (action === 'present' ? rest.length === 3 && /^[\da-f]{12}$/.test(rest[1]) && ['60', '120'].includes(rest[2]) :
      action === 'memory' ? rest.length === 2 && ['steady','peak'].includes(rest[1]) :
      action === 'deadline-probe' ? rest.length === 2 && /^[\da-f]{12}$/.test(rest[1]) : rest.length === 1),
  'Use: identify|prepare-cold|cold-proxy|layers --synthetic-only; present --synthetic-only <layer-key> 60|120; deadline-probe --synthetic-only <layer-key>; memory --synthetic-only steady|peak; or video.');
  const shell = adbShell(env.RSFL_QA_SERIAL), identity = verifyBuild(shell, env.RSFL_RELEASE_SHA256);
  if (action === 'identify') return { ...identity, model: shell('getprop ro.product.model'), androidAPI: shell('getprop ro.build.version.sdk') };
  if (action === 'layers') return { ...identity, contentCandidates: layerNames(shell(`dumpsys SurfaceFlinger --list | grep -F '${PKG}/'`)).map(name => ({ key: layerKey(name), name })) };
  if (action === 'deadline-probe') {
    const names = layerNames(shell(`dumpsys SurfaceFlinger --list | grep -F '${PKG}/'`)).filter(n=>layerKey(n)===rest[1]);
    requireThat(names.length===1,'Select one active candidate SurfaceView key from layers.');
    const mainPid = () => candidateProcesses(shell,identity.user).find(p=>p.name===PKG).pid;
    const pid = mainPid(), rows = shell(deadline.command(names[0]));
    requireThat(mainPid()===pid,'Candidate process changed during the probe.');
    return {...identity,layer:names[0],...deadline.parse(rows,pid)};
  }
  if (action === 'present') return { ...identity, ...await frameWindow(shell, rest[1], Number(rest[2])) };
  if (action === 'memory') return { ...identity, ...await memoryWindow(shell, identity.user, rest[1]) };
  shell(`am force-stop --user ${identity.user} ${PKG}`);
  if (action === 'prepare-cold') return { ...identity, state: 'candidate-stopped-open-from-launcher-for-camera-trial' };
  return { ...identity, ...parseLaunch(shell(`am start -W --user ${identity.user} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${ACT}`)) };
}
module.exports = { parseLaunch, verifyBuild, layerNames, layerSnapshot, layerCounter, candidateProcesses, totalPss, video, main, specs, percentile };
if (require.main === module) main(process.argv.slice(2), process.env).then(r => console.log(JSON.stringify(r)))
  .catch(e => { console.error(e instanceof SyntaxError ? 'Expected numeric JSON trial rows.' : e.message); process.exitCode = 1; });
