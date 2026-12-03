'use strict';
// Absolute device BOOTTIME for captured pixels, never the physical panel's clock.
const { spawnSync } = require('node:child_process');
const { specs, percentile } = require('./candidate.cjs');
const check = (condition, reason) => { if (!condition) throw Error(reason); };
const OLD = '#VV1NSC0PET1ME!#', NEW = '#VV1NSC0PET1ME2#';

function track(packet) {
  const magic = packet.toString('ascii', 0, 16);
  if (magic !== OLD && magic !== NEW) return null;
  const v2 = magic === NEW, countAt = v2 ? 28 : 16;
  check(packet.length >= countAt + 4 && (!v2 || packet.readUInt32LE(16) === 2), 'Unsupported Winscope version.');
  const count = packet.readUInt32LE(countAt);
  check(count > 1 && count <= 4000 && packet.length === countAt + 4 + count * 8, 'Invalid Winscope frame count.');
  const us = Array.from({ length: count }, (_, i) => {
    const stamp = packet.readBigUInt64LE(countAt + 4 + 8 * i);
    const n = Number(v2 ? stamp / 1000n : stamp);
    check(Number.isSafeInteger(n) && n > 0, 'Invalid absolute frame timestamp.');
    return n;
  });
  check(us.every((v, i) => i === 0 || v > us[i - 1]), 'Unordered or duplicate Winscope frames.');
  return us;
}

// Android 12 can mux a single zero-duration `mett` sample. FFprobe lists the
// stream but omits its packet even with -ignore_editlist. Follow its sample
// table; searching the movie for a magic string could match a video payload.
function tableTracks(bytes, count, frames) {
  const boxes = (lo,hi) => {
    const list=[];
    for(let pos=lo;pos<hi;) {
      check(hi-pos>=8 && list.length<4096,'Malformed MP4 box table.');
      let n=bytes.readUInt32BE(pos), header=8;
      if(n===1) {
        check(hi-pos>=16,'Truncated MP4 box.');
        n=Number(bytes.readBigUInt64BE(pos+8)); header=16;
      } else if(!n) n=hi-pos;
      check(Number.isSafeInteger(n) && n>=header && n<=hi-pos,'MP4 box exceeds its container.');
      list.push({type:bytes.toString('ascii',pos+4,pos+8),start:pos+header,end:pos+n});
      pos+=n;
    }
    return list;
  };
  const only=(list,type)=>{
    const hits=list.filter(b=>b.type===type); check(hits.length===1,`Missing or duplicate MP4 ${type} box.`); return hits[0];
  };
  const children=b=>boxes(b.start,b.end);
  const body=b=>bytes.subarray(b.start,b.end);
  const root=boxes(0,bytes.length),mdats=root.filter(b=>b.type==='mdat'),result=[],ranges=[];
  for(const trak of children(only(root,'moov')).filter(b=>b.type==='trak')) {
    const mdia=children(only(children(trak),'mdia')), handler=body(only(mdia,'hdlr'));
    if(handler.toString('ascii',8,12)!=='meta') continue;
    const table=children(only(children(only(mdia,'minf')),'stbl')), desc=only(table,'stsd');
    check(desc.end-desc.start>=8,'Truncated MP4 metadata descriptions.');
    const entries=boxes(desc.start+8,desc.end);
    if(!entries.some(b=>b.type==='mett')) continue;
    check(entries.length===1 && bytes.readUInt32BE(desc.start+4)===1 &&
      body(entries[0]).toString('latin1').split('\0').includes('application/octet-stream'),'Unsupported metadata sample description.');
    const sc=body(only(table,'stsc')), sz=body(only(table,'stsz')), ts=body(only(table,'stts'));
    check(sc.length===20 && [4,8,12,16].every(i=>sc.readUInt32BE(i)===1) &&
      ts.length===16 && ts.readUInt32BE(4)===1 && ts.readUInt32BE(8)===1 &&
      sz.length>=12 && sz.readUInt32BE(8)===1,'Expected one metadata sample in one local chunk.');
    const fixed=sz.readUInt32BE(4);
    check(sz.length===(fixed?12:16),'Malformed metadata sample size table.');
    const len=fixed||sz.readUInt32BE(12);
    const chunks=table.filter(b=>b.type==='stco'||b.type==='co64');
    check(chunks.length===1,'Missing or ambiguous metadata chunk offsets.');
    const offsets=body(chunks[0]), wide=chunks[0].type==='co64';
    check(offsets.length===(wide?16:12) && offsets.readUInt32BE(4)===1,'Unsupported metadata chunk table.');
    const off=wide?Number(offsets.readBigUInt64BE(8)):offsets.readUInt32BE(8), end=off+len;
    check(Number.isSafeInteger(end) && len>0 && mdats.some(b=>off>=b.start&&end<=b.end),'Metadata sample is outside MP4 media data.');
    check(frames.every(p=>{
      const start=Number(p.pos),size=Number(p.size);
      return Number.isSafeInteger(start) && Number.isSafeInteger(size) && size>0 && (end<=start || off>=start+size);
    }) && ranges.every(r=>end<=r[0]||off>=r[1]),'Overlapping video or metadata samples.');
    ranges.push([off,end]);
    const us=track(bytes.subarray(off,end)); check(us,'No supported Winscope metadata in its declared sample.');
    result.push(us);
  }
  check(result.length===count,'Declared and recovered metadata streams do not match.');
  return result;
}

function align(bytes, probe) {
  const video = probe.streams.filter(s => s.codec_type === 'video');
  check(video.length === 1 && video[0].has_b_frames === 0, 'Expected one unreordered screenrecord video stream.');
  const frames = probe.packets.filter(p => p.stream_index === video[0].index);
  const metadata=probe.streams.filter(s=>s.codec_type==='data' && s.codec_tag_string==='mett');
  check(metadata.length>0 && metadata.length<=2,'No supported absolute Winscope metadata; relative MP4 time cannot be used.');
  const packets=probe.packets.filter(p=>metadata.some(s=>s.index===p.stream_index));
  const missing=metadata.some(s=>!packets.some(p=>p.stream_index===s.index));
  if(!missing) check(metadata.every(s=>packets.filter(p=>p.stream_index===s.index).length===1),'Expected one packet per metadata track.');
  const tracks = missing ? tableTracks(bytes,metadata.length,frames) : [];
  for (const p of (missing?[]:packets)) {
    const offset = Number(p.pos), len = Number(p.size);
    check(Number.isSafeInteger(offset) && Number.isSafeInteger(len) && offset >= 0 && len > 0 && offset + len <= bytes.length, 'Invalid metadata packet location.');
    const us = track(bytes.subarray(offset, offset + len));
    check(us,'No supported Winscope metadata in its declared packet.');
    tracks.push(us);
  }
  check(tracks.length > 0 && tracks.length <= 2, 'No supported absolute Winscope metadata; relative MP4 time cannot be used.');
  const us = tracks[0];
  check(frames.length === us.length && Number(video[0].nb_read_frames) === us.length, 'Decoded frames, packets and absolute timestamps do not match.');
  check(tracks.every(t => t.length === us.length && t.every((s, i) => Math.abs(s - us[i]) <= 2000)), 'Conflicting Winscope clocks.');
  const pts = frames.map(p => Number(p.pts_time));
  check(pts.every((v, i) => Number.isFinite(v) && (!i || v > pts[i - 1]) &&
    Math.abs((v - pts[0]) * 1e6 - (us[i] - us[0])) < 2500), 'Variable frame times disagree with absolute device timestamps.');
  return us;
}
function readFrameTimes(file, bytes) {
  const p = spawnSync('ffprobe', ['-v','error','-count_frames','-show_packets','-show_streams','-show_entries',
    'stream=index,codec_type,codec_tag_string,has_b_frames,nb_read_frames:packet=stream_index,pos,size,pts_time','-of','json',file],
  { encoding:'utf8', timeout:20000, maxBuffer:4*1024*1024, windowsHide:true });
  check(!p.error && p.status === 0, 'ffprobe could not decode the recording.');
  return align(bytes, JSON.parse(p.stdout));
}
// /proc/uptime truncates (not rounds) CLOCK_BOOTTIME to 10 ms.
function anchor(a, b) {
  const tick = x => {
    check(/^\d{1,9}\.\d{2}$/.test(x), 'Invalid Android /proc/uptime.');
    return Number(x.replace('.', '')) * 10000;
  };
  const start = tick(a), end = tick(b);
  check(end >= start && end - start < 8e6, 'Invalid action interval.');
  return [start, end + 10000];
}
function observed(scenario, clocks, marks, trigger, probe) {
  check(Object.hasOwn(specs, scenario) && Array.isArray(marks) && marks.length === specs[scenario].length &&
    marks.every((m,i) => Number.isInteger(m) && m > 0 && m < clocks.length && (!i || m >= marks[i-1])), 'Use zero-based first positive frame indexes, with a preceding negative frame.');
  for (const range of [trigger,probe]) check(Array.isArray(range) && range.length===2 && range.every(Number.isSafeInteger) &&
    range[0]>0 && range[1]>range[0] && range[1]-range[0]<=8010000, 'Invalid recorded action interval.');
  check(probe[0]>=trigger[0] && clocks[0] < trigger[0] && clocks.at(-1) >= probe[0], 'Recording does not cover the action.');
  return marks.map((m,i) => {
    const first = clocks[m], previous = clocks[m-1];
    check(first >= (scenario === 'cold' && i === 1 ? probe[0] : trigger[0]), 'Feedback precedes the corresponding action.');
    return [Math.max(0,previous - trigger[1] - 1)/1000, (first - trigger[0] + 1)/1000];
  });
}
function summarize(scenario, observations) {
  check(Object.hasOwn(specs,scenario) && Array.isArray(observations) && observations.length > 0 && observations.length <= 30, 'Use 1–30 trials of one scenario; retain failures as null.');
  const good = observations.filter(x => x !== null);
  const metrics = specs[scenario].map(([name,budgetMs], i) => {
    if (!good.length) return { name, budgetMs, status:'failed-trial' };
    const bands = p => [0,1].map(edge => percentile(good.map(x => x[i][edge]),p));
    const p95 = bands(.95);
    return { name,budgetMs,p50IntervalMs:bands(.5),p95IntervalMs:p95,status:
      good.length !== observations.length ? 'failed-trial' : good.length < 30 ? 'incomplete' :
        p95[1] <= budgetMs ? 'within-this-timing-budget' : p95[0] > budgetMs ? 'over-budget' : 'uncertain-at-capture-resolution' };
  });
  return { method:'device-event-to-captured-pixels',scenario,trials:observations.length,failed:observations.length-good.length,metrics };
}

// Suggest, never score, a human-identified glyph/state in an operator-selected crop.
// Animated backgrounds, similar states and narrow visual differences can be ambiguous.
function locate(file, clocks, trigger, ref, roi) {
  check(Number.isInteger(ref) && ref>0 && ref<clocks.length && clocks[ref]>=trigger[0] &&
    /^\d{1,5},\d{1,5},\d{1,3},\d{1,3}$/.test(roi), 'Use a known positive frame and x,y,width,height for the marked control only.');
  const [x,y,w,h]=roi.split(',').map(Number);
  check(w>=4 && h>=4 && w*h<=8192,'Use a tight 4+ pixel crop of at most 8192 pixels.');
  const bufSize=w*h, output=spawnSync('ffmpeg',['-nostdin','-v','error','-i',file,'-an','-sn','-dn',
    '-vf',`format=gray,crop=${w}:${h}:${x}:${y}:exact=1`,'-fps_mode','passthrough','-pix_fmt','gray','-f','rawvideo','pipe:1'],
  {timeout:20000,maxBuffer:bufSize*clocks.length+65536,windowsHide:true});
  check(!output.error && output.status===0 && output.stdout.length===bufSize*clocks.length,'Crop decode failed or frame count changed.');
  const frame=i=>output.stdout.subarray(i*bufSize,(i+1)*bufSize), reference=frame(ref);
  check(Math.max(...reference)-Math.min(...reference)>=32,'Positive crop has insufficient glyph/detail contrast.');
  const diff=i=>{const f=frame(i); let total=0; for(let j=0;j<f.length;j++) total+=Math.abs(f[j]-reference[j]);return total/f.length;};
  const pre=clocks.findLastIndex(t=>t<trigger[0]);
  check(pre>=0 && diff(pre)>=8,'The pre-action crop already matches, or the reference is not visually distinctive.');
  const matched=i=>diff(i)<=2;
  for(let i=pre+1;i<=ref && i+1<clocks.length;i++) {
    if(matched(i) && matched(i+1)) return {candidateFrame:i,precedingFrame:i-1,referenceFrame:ref,reviewRequired:true};
  }
  return {candidateFrame:null,referenceFrame:ref,reviewRequired:true};
}
module.exports = { check, track, align, readFrameTimes, anchor, observed, summarize, locate };
