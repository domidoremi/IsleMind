'use strict';
// API 31 capability probe. A recent compositor ring is not a complete workload.
const check = (ok, reason) => { if (!ok) throw Error(reason); };
function command(name) {
  check(name.length <= 240 && /^[\w .:@()[\]#/-]+$/.test(name), 'Unsupported layer name.');
  const exact = name.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
  // Toybox sed retains the marker only within this exact layer block. Other
  // Layer names, app data, system timings and unrecognised fields stay on-device.
  const match = `^[[:space:]]*Layer - (TX - )?${exact}([[:space:]]+\\[\\*\\])?[[:space:]]*$`;
  const script = `/^Number of display frames : [0-9]+$/{p;b;}
/^Display Frame [0-9]+/{h;b;}
/${match}/{s/.*/MATCH/;h;p;b;}
/^[[:space:]]*Layer - /{s/.*/OTHER/;h;b;}
x
/^MATCH$/!{x;b;}
x
/^[[:space:]]*(Token:|Is Buffer\\?:|Owner Pid :|Layer ID :|Present State :|Prediction State :|Present delta:|Expected[[:space:]]*\\||Actual[[:space:]]*\\|)/p`;
  return `dumpsys SurfaceFlinger --frametimeline -all | sed -n -E '${script}'`;
}
function parse(text, pid) {
  const header = /^Number of display frames : (\d+)$/m.exec(text);
  if (!header) return { status:'unsupported-or-denied', deadlineMissPercent:null };
  const records = text.split(/^MATCH\s*$/m).slice(1);
  const count = { matchedRecords:records.length, nonBuffer:0, dropped:0, unknownState:0, presented:0,
    noValidPrediction:0, noPresentationPair:0, roundedTie:0, missed:0, onTime:0 };
  const layers = new Set(), tokens = new Set();
  let ambiguous = false;
  function field(block,key) {
    const all = block.split(/\r?\n/).map(x=>x.trim()).filter(x=>x.startsWith(key));
    return all.length===1 ? all[0].slice(key.length).trim() : '';
  }
  function present(block,key) {
    const lines=block.split(/\r?\n/).map(s=>s.trim()).filter(s=>new RegExp(`^${key}\\s*\\|`).test(s));
    if(lines.length!==1) return null;
    const cols=lines[0].split('|').map(s=>s.trim());
    return cols.length===4 && /^\d+\.\d{2}$/.test(cols[3]) ? Number(cols[3].replace('.','')) : null;
  }
  for (const r of records) {
    const buffer=field(r,'Is Buffer?:');
    if (buffer==='0') {count.nonBuffer++;continue;}
    const layer=field(r,'Layer ID :');
    if(buffer!=='1'||field(r,'Owner Pid :')!==String(pid)||!/^\d+$/.test(layer)) {ambiguous=true;continue;}
    layers.add(layer);
    const state=field(r,'Present State :');
    if(state==='Dropped') {count.dropped++;continue;}
    if(state!=='Presented') {count.unknownState++;continue;}
    count.presented++;
    const token=field(r,'Token:');
    if(field(r,'Prediction State :')!=='Valid'||!/^\d+$/.test(token)) {count.noValidPrediction++;continue;}
    if(tokens.has(token)) ambiguous=true;
    tokens.add(token);
    const expected=present(r,'Expected'), actual=present(r,'Actual');
    // AOSP clamps a negative actual time relative to the ring base to zero.
    if(!(expected>0 && actual>0)) {count.noPresentationPair++;continue;}
    if(actual>expected) count.missed++;
    else if(actual<expected || /^0\.000000$/.test(field(r,'Present delta:'))) count.onTime++;
    else count.roundedTie++; // Present delta is *absolute*, not signed.
  }
  if(layers.size>1) ambiguous=true;
  const classified=count.missed+count.onTime;
  const status=ambiguous?'ambiguous-owner-layer-or-token':!count.presented?'no-presented-target-buffer':
    !classified?'no-classifiable-present-pair':classified!==count.presented||count.unknownState?'partial-pairs':'pairs-in-recent-ring';
  const bounds=ambiguous||!classified||count.unknownState ? null :
    [100*count.missed/count.presented,100*(count.presented-count.onTime)/count.presented];
  return {status,retainedDisplayFrames:Number(header[1]),...count,
    recentPresentedMissPercentBounds:bounds,deadlineMissPercent:null};
}
module.exports={command,parse};
