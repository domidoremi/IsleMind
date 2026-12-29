'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { verifyBuild, specs } = require('./candidate.cjs');
const { check, readFrameTimes, anchor, observed, summarize, locate } = require('./display-timing.cjs');
const pkg = 'com.islemind.rsfl', activity = `${pkg}/.MainActivity`;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const consent = '--record-synthetic-screen';
const limit = 16 * 1024 * 1024;
function focusedCandidate(user) {
  check(/^\d{1,6}$/.test(user),'Invalid Android profile.');
  return `[ "$(am get-current-user)" = "${user}" ] && dumpsys window | grep -Eq 'mCurrentFocus=Window\\{[^}]* u${user} com[.]islemind[.]rsfl/(com[.]islemind[.]rsfl)?[.]MainActivity\\}'`;
}

function target(xml, scenario) {
  const nodes = [...xml.matchAll(/<node\b([^>]+)>/g)].map(m =>
    Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(a => [a[1],a[2]])))
    .filter(n => n.package === pkg && n.enabled === 'true');
  const labelled = (node, labels) => ['text','content-desc','tooltip'].some(k => labels.includes(node[k]));
  check(nodes.some(n => labelled(n,['资料与更多','会话与模型'])), 'The foreground candidate is not the identified chat screen.');
  check(nodes.some(n => labelled(n,['回放基准：一千条合成消息'])), 'The selected conversation is not the named synthetic replay fixture.');
  if (scenario==='stop') check(nodes.some(n => labelled(n,['WorkBuddy · rsfl-replay'])), 'Select the synthetic replay model before measuring Stop.');
  const editors = nodes.filter(n => n.class === 'android.widget.EditText' && n['pass' + 'word'] === 'false' &&
    ['','输入消息'].includes(n.text) && ['','输入消息',undefined].includes(n['content-desc']));
  check(editors.length === 1, 'Start in the synthetic chat with exactly one empty composer. No action taken.');
  if (scenario === 'input') check(editors[0].focused === 'true', 'Focus the empty composer and settle the keyboard before measuring input.');
  if (scenario === 'cold') check(editors[0].focused !== 'true', 'Dismiss and unfocus the empty composer before preparing cold launch.');
  const choices = scenario === 'stop' ? nodes.filter(n => labelled(n,['停止']) && n.clickable === 'true') : editors;
  check(choices.length === 1, 'No unique enabled Stop in the synthetic chat; no tap allowed.');
  const m = /^\[(\d{1,5}),(\d{1,5})\]\[(\d{1,5}),(\d{1,5})\]$/.exec(choices[0].bounds);
  check(m && +m[3] > +m[1] && +m[4] > +m[2], 'Invalid control bounds.');
  return [Math.floor((+m[1]+ +m[3])/2),Math.floor((+m[2]+ +m[4])/2)];
}
function sessionScript(id, user, scenario, xy, lag) {
  check(/^[a-f0-9]{24}$/.test(id) && /^\d{1,6}$/.test(user) && Object.hasOwn(specs,scenario) &&
    xy.length === 2 && xy.every(n=>Number.isInteger(n)&&n>=0&&n<=99999) &&
    Number.isInteger(lag) && lag >= 100 && lag <= 2000, 'Invalid capture parameters.');
  // Use device uptime, not host dispatch times. No broad kill, rm or settings changes.
  const press = `/system/bin/input tap ${xy.join(' ')}`;
  const steps = scenario === 'cold' ? `
am force-stop --user ${user} ${pkg} || exit 72
if pidof ${pkg} >/dev/null; then exit 73; fi
read a rest < /proc/uptime || exit 74
cmd activity start-activity --user ${user} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${activity} >/dev/null || exit 75
read b rest < /proc/uptime || exit 74
sleep ${(lag/1000).toFixed(3)}
focus || exit 76
${press} >/dev/null || exit 77
focus || exit 76
read c rest < /proc/uptime || exit 74
/system/bin/input keyevent KEYCODE_X >/dev/null || exit 77
read d rest < /proc/uptime || exit 74` : `
read a rest < /proc/uptime || exit 74
${scenario === 'stop' ? press : '/system/bin/input keyevent KEYCODE_X'} >/dev/null || exit 77
read b rest < /proc/uptime || exit 74
c=$a; d=$b`;
  return `umask 077
dir=/data/local/tmp/rsfl-display-${id}
mkdir "$dir" || exit 70
rec=
cleanup() {
  if [ -n "$rec" ]; then wait "$rec" 2>/dev/null; fi
  if [ -d "$dir" ] && [ ! -L "$dir" ]; then
    if [ -f "$dir/trial.mp4" ] && [ ! -L "$dir/trial.mp4" ]; then rm "$dir/trial.mp4"; fi
    rmdir "$dir"
  fi
}
trap cleanup EXIT
trap 'exit 79' HUP INT TERM
focus() { ${focusedCandidate(user)}; }
focus || exit 76
screenrecord --time-limit 7 --bit-rate 4000000 "$dir/trial.mp4" </dev/null >/dev/null 2>&1 &
rec=$!
sleep 0.8
kill -0 "$rec" || exit 71
focus || exit 76
${steps}
wait "$rec"; result=$?; rec=
[ "$result" = 0 ] && [ -s "$dir/trial.mp4" ] && [ ! -L "$dir/trial.mp4" ] || exit 78
focus || exit 76
hash=$(sha256sum "$dir/trial.mp4") || exit 78
printf 'RSFL2 %s %s %s %s %s\\n' "$a" "$b" "$c" "$d" "\${hash%% *}"
base64 "$dir/trial.mp4" || exit 78
trap - EXIT
cleanup || exit 81
`;
}
function runAdb(serial) {
  check(/^[a-zA-Z0-9][\w.:-]{0,127}$/.test(serial ?? ''), 'Set RSFL_QA_SERIAL to the authorized physical test device.');
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  return (args, options) => spawnSync(exe,['-s',serial,...args],{timeout:15000,maxBuffer:2*1024*1024,windowsHide:true,...options});
}
function readEnvelope(buf) {
  // adb shell can translate LF to CRLF on Windows, including *inside* an MP4.
  // Transfer printable data after recording and verify against the device bytes.
  const newline=buf.indexOf(10);
  const header=newline>0 && newline<160 && /^RSFL2 (\d+\.\d\d) (\d+\.\d\d) (\d+\.\d\d) (\d+\.\d\d) ([a-f0-9]{64})\r?$/.exec(buf.toString('ascii',0,newline));
  check(header,'Invalid recording envelope.');
  const bytes=Buffer.from(buf.subarray(newline+1).toString('ascii'),'base64');
  check(bytes.length>32 && bytes.length<=limit && bytes.toString('ascii',4,8)==='ftyp' && digest(bytes)===header[5],
    'Recording payload is not the original on-device MP4.');
  return {bytes,trigger:anchor(header[1],header[2]),probe:anchor(header[3],header[4])};
}
function capture(scenario, dest, env) {
  check(Object.hasOwn(specs,scenario) && /^[\w.-]{1,80}$/.test(env.RSFL_QA_CONDITION ?? ''), 'Set RSFL_QA_CONDITION for the fixed fixture, theme, keyboard and display setup.');
  const lag = Number(env.RSFL_COLD_PROBE_MS ?? 700);
  const id = randomBytes(12).toString('hex'), adb = runAdb(env.RSFL_QA_SERIAL);
  const shell = cmd => {
    const r=adb(['shell',cmd],{encoding:'utf8'});
    check(!r.error && r.status === 0,'Scoped Android preflight unavailable or denied.');
    return r.stdout.trim();
  };
  const sha=env.RSFL_RELEASE_SHA256, identity=verifyBuild(shell,sha);
  check(Number(shell('getprop ro.build.version.sdk'))>=30, 'This capture path requires a supported Android 11+ screenrecord.');
  const tool=spawnSync('ffprobe',['-version'],{windowsHide:true,encoding:'utf8',timeout:5000});
  check(!tool.error && tool.status===0, 'Install ffprobe on the host before capturing.');
  shell(focusedCandidate(identity.user));
  // On API 31 /dev/stdout can return only "UI hierarchy dumped" without the
  // tree. Stream /dev/tty using exec-out; do not persist or log a device dump.
  const tree=adb(['exec-out','uiautomator','dump','/dev/tty'],{encoding:'utf8'});
  check(!tree.error && tree.status===0 && tree.stdout.includes('</hierarchy>'), 'No complete UI hierarchy from the synthetic screen.');
  shell(focusedCandidate(identity.user));
  const xy=target(tree.stdout,scenario);
  const script=sessionScript(id,identity.user,scenario,xy,lag);
  const folder=path.resolve(dest);
  fs.mkdirSync(folder,{mode:0o700}); // Must be a new directory; never overwrite previous/private recordings.
  const record = { v:1, id, scenario, user:identity.user, deviceKey:digest(env.RSFL_QA_SERIAL), sha256:identity.sha256,
    condition:env.RSFL_QA_CONDITION, coldProbeDelayMs:scenario==='cold'?lag:null };
  try {
    const result=adb(['shell','-T','sh'],{input:Buffer.from(script),timeout:38000,maxBuffer:Math.ceil(limit*1.5)});
    check(!result.error && result.status===0, `Scoped capture aborted (status ${result.status ?? 'transport'}); check foreground, Android tools and authorization. If disconnected inspect only /data/local/tmp/rsfl-display-${id}.`);
    const {bytes,trigger,probe}=readEnvelope(result.stdout);
    const video=path.join(folder,'trial.mp4');
    fs.writeFileSync(video,bytes,{flag:'wx',mode:0o600});
    const frames=readFrameTimes(video,bytes);
    check(frames[0]<trigger[0] && frames.at(-1)>=probe[0], 'Video did not bracket the action/echo probe.');
    const after=verifyBuild(shell,sha);
    check(after.user===identity.user,'Foreground user changed during the recording.');
    Object.assign(record,{videoHash:digest(bytes),trigger,probe,frameCount:frames.length});
  } catch(e) {
    fs.writeFileSync(path.join(folder,'trial.json'),JSON.stringify({...record,failed:true}),{flag:'wx',mode:0o600}); throw e;
  }
  fs.writeFileSync(path.join(folder,'trial.json'),JSON.stringify(record),{flag:'wx',mode:0o600});
  return { folder,scenario,frames:record.frameCount,reviewRequired:true };
}
function loadVideo(folder,r) {
  const video=path.join(folder,'trial.mp4');
  check(fs.statSync(video).size<=limit,'Unexpected recording size.');
  const bytes=fs.readFileSync(video);
  check(digest(bytes)===r.videoHash,'Recording is not the trial originally captured.');
  const frames=readFrameTimes(video,bytes);
  check(frames.length===r.frameCount,'Frame count changed.');
  return {video,frames};
}
function score(scenario,rows) {
  check(Object.hasOwn(specs,scenario) && Array.isArray(rows) && rows.length>0 && rows.length<=30,'Expected 1–30 review rows.');
  let condition; const seen=new Set();
  const intervals=rows.map(row=>{
    if(row===null) return null;
    check(row && typeof row.dir==='string','Each row needs a trial directory and reviewed frame numbers.');
    const folder=path.resolve(row.dir), r=JSON.parse(fs.readFileSync(path.join(folder,'trial.json'),'utf8'));
    check(r.v===1 && r.scenario===scenario && /^[a-f0-9]{24}$/.test(r.id) && !seen.has(r.id),'Duplicate or mismatched trial.');
    seen.add(r.id);
    const key=JSON.stringify([r.user,r.deviceKey,r.sha256,r.condition,r.coldProbeDelayMs]);
    check(condition===undefined || key===condition,'Device, APK, profile or fixed test conditions differ.'); condition=key;
    if(r.failed || row.frames===null) return null;
    const {frames}=loadVideo(folder,r);
    return observed(scenario,frames,row.frames,r.trigger,r.probe);
  });
  return summarize(scenario,intervals);
}
async function main(args,env) {
  const [action,scenario,flag,dest]=args;
  if(action==='capture' && args.length===4 && flag===consent) return capture(scenario,dest,env);
  if(action==='locate' && args.length===4) {
    const folder=path.resolve(scenario), r=JSON.parse(fs.readFileSync(path.join(folder,'trial.json'),'utf8'));
    const {video,frames}=loadVideo(folder,r); return locate(video,frames,r.trigger,Number(flag),dest);
  }
  if(action==='score' && args.length===2 && !process.stdin.isTTY) {
    let text=''; for await(const chunk of process.stdin) {text+=chunk;check(text.length<=65536,'Input too large.');}
    return score(scenario,JSON.parse(text.replace(/^\uFEFF/,'')));
  }
  throw Error(`Use: capture cold|input|stop ${consent} <new-local-trial-dir>; locate <trial-dir> <positive-frame> x,y,w,h; or pipe review JSON to: score cold|input|stop.`);
}
module.exports={target,sessionScript,readEnvelope,score};
if(require.main===module) main(process.argv.slice(2),process.env).then(r=>console.log(JSON.stringify(r)))
  .catch(e=>{console.error(e.message);process.exitCode=1;});
