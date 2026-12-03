'use strict';
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {spawnSync}=require('node:child_process');
const {track,align,readFrameTimes,anchor,observed,summarize,locate}=require('./display-timing.cjs');
const {target,sessionScript,readEnvelope}=require('./display-capture.cjs');
test('Windows adb newline translation preserves the MP4 and rejects a changed payload',()=>{
  const movie=Buffer.alloc(80,10);
  movie.write('ftyp',4); movie[17]=13; movie[18]=10; movie[19]=255;
  const digest=require('node:crypto').createHash('sha256').update(movie).digest('hex');
  const header=`RSFL2 100.00 100.02 100.00 100.02 ${digest}\r\n`;
  const wire=b=>Buffer.from(header+b.toString('base64').match(/.{1,76}/g).join('\r\n')+'\r\n');
  assert.deepEqual(readEnvelope(wire(movie)).bytes,movie);
  const changed=Buffer.from(movie);changed[20]^=1;
  assert.throws(()=>readEnvelope(wire(changed)),/original/);
});
function packet(us,modern=false) {
  const k=modern?28:16, bytes=Buffer.alloc(k+4+us.length*8);
  bytes.write(modern?'#VV1NSC0PET1ME2#':'#VV1NSC0PET1ME!#');
  if(modern) bytes.writeUInt32LE(2,16);
  bytes.writeUInt32LE(us.length,k);
  us.forEach((n,i)=>bytes.writeBigUInt64LE(BigInt(n)*(modern?1000n:1n),k+4+i*8));return bytes;
}
// MPEG-4 'mett' timed metadata, one sample, as written by Android's muxer.
// FFmpeg CLI can demux this track but its raw-data muxer cannot author it.
function attachMetadata(video,sample,android12=false) {
  const u=n=>{const b=Buffer.alloc(4);b.writeUInt32BE(n);return b;};
  const box=(tag,...body)=>{const b=Buffer.concat(body);return Buffer.concat([u(b.length+8),Buffer.from(tag),b]);};
  const full=(tag,...body)=>box(tag,u(0),...body);
  let m=0; while(m+8<=video.length && video.toString('ascii',m+4,m+8)!=='moov') m+=video.readUInt32BE(m);
  assert.equal(m+video.readUInt32BE(m),video.length);
  const entry=box('mett',android12?Buffer.from('application/octet-stream\0'):Buffer.from([0,0,0,0,0,0,0,1,0]),Buffer.from('application/octet-stream\0'));
  const table=box('stbl',full('stsd',u(1),entry),full('stts',u(1),u(1),u(android12?0:400)),full('stsc',u(1),u(1),u(1),u(1)),
    android12?full('stsz',u(0),u(1),u(sample.length)):full('stsz',u(sample.length),u(1)),
    android12?full('co64',u(1),u(0),u(m+8)):full('stco',u(1),u(m+8)));
  const mdhd=full('mdhd',u(0),u(0),u(1000),u(400),Buffer.from([0x55,0xc4,0,0]));
  const hdlr=full('hdlr',u(0),Buffer.from('meta'),Buffer.alloc(12),Buffer.from('Winscope\0'));
  const data=box('dinf',full('dref',u(1),box('url ',u(1))));
  const tkhd=Buffer.alloc(84);tkhd.writeUInt32BE(7,0);tkhd.writeUInt32BE(2,12);tkhd.writeUInt32BE(400,20);
  const trak=box('trak',box('tkhd',tkhd),box('mdia',mdhd,hdlr,box('minf',full('nmhd'),data,table)));
  return Buffer.concat([video.subarray(0,m),box('mdat',sample),box('moov',video.subarray(m+8),trak)]);
}
test('nonuniform absolute frames: version/units, absent or relative-only tracks and malformed timing fail closed',()=>{
  const times=[10000400,10019400,10071400], bytes=packet(times);
  assert.deepEqual(track(bytes),times);assert.deepEqual(track(packet(times,true)),times);
  assert.throws(()=>track(bytes.subarray(0,-1)),/count/); assert.throws(()=>track(packet([6,4])),/Unordered/);
  const probe={streams:[{codec_type:'video',index:0,nb_read_frames:'3',has_b_frames:0}],
    packets:[0,.019,.071].map(pts_time=>({stream_index:0,pts_time}))};
  assert.throws(()=>align(bytes,probe),/No supported/);
  probe.streams.push({index:1,codec_type:'data',codec_tag_string:'mett'});
  probe.packets.push({stream_index:1,pos:0,size:bytes.length});
  assert.deepEqual(align(bytes,probe),times);
  probe.packets[2].pts_time=.2; assert.throws(()=>align(bytes,probe),/disagree/);
});
test('recovers the omitted zero-duration Android 12 sample only from its own chunk table',()=>{
  const clocks=[12112090663053,12112090679711,12112091397549],sample=packet(clocks);
  // A second, valid-looking sentinel deliberately sits in *video* media data.
  const mdat=Buffer.alloc(sample.length+8); mdat.writeUInt32BE(mdat.length); mdat.write('mdat',4); sample.copy(mdat,8);
  const emptyMoov=Buffer.from([0,0,0,8,0x6d,0x6f,0x6f,0x76]);
  const movie=attachMetadata(Buffer.concat([mdat,emptyMoov]),sample,true);
  const probe={streams:[{index:0,codec_type:'video',has_b_frames:0,nb_read_frames:'3'},{index:1,codec_type:'data',codec_tag_string:'mett'}],
    packets:clocks.map((t,i)=>({stream_index:0,pos:8+i*8,size:i===2?mdat.length-24:8,pts_time:(t-clocks[0])/1e6}))};
  assert.deepEqual(align(movie,probe),clocks);
  const co64=movie.indexOf('co64')+12;
  const bad=Buffer.from(movie); bad.writeBigUInt64BE(8n,co64);
  assert.throws(()=>align(bad,probe),/Overlapping/);
  bad.writeBigUInt64BE(BigInt(movie.length),co64);assert.throws(()=>align(bad,probe),/outside/);
  const wrongClock=Buffer.from(movie); wrongClock.writeBigUInt64LE(BigInt(clocks[2]+10000),mdat.length+8+20+16);
  assert.throws(()=>align(wrongClock,probe),/disagree/);
});
test('keeps both event and actual captured-frame uncertainty, shared deadlines, failed and incomplete trials',()=>{
  const t=anchor('123.10','123.12');assert.deepEqual(t,[123100000,123130000]);
  const stamps=[123000000,123145000,123210000,123260000];
  const row=observed('input',stamps,[2],t,t);
  assert.deepEqual(row,[[14.999,110.001]]);
  assert.equal(summarize('input',Array(30).fill(row)).metrics[0].status,'uncertain-at-capture-resolution');
  assert.equal(summarize('stop',Array(30).fill(row)).metrics[0].status,'within-this-timing-budget');
  assert.equal(summarize('input',[row]).metrics[0].status,'incomplete');
  assert.equal(summarize('input',[row,null]).metrics[0].status,'failed-trial');
  assert.throws(()=>observed('cold',stamps,[2,2],t,[123230000,123250000]),/precedes/);
  assert.throws(()=>observed('input',stamps,[0],t,t),/preceding/);
});
test('only a unique candidate empty editor or explicitly labelled Stop can be targeted; no arbitrary command or coordinates',()=>{
  const n=(body)=>`<node package="com.islemind.rsfl" enabled="true" bounds="[10,20][30,60]" ${body}/>`;
  const editor=n('class="android.widget.Button" content-desc="资料与更多"')+n('content-desc="回放基准：一千条合成消息"')+
    n('content-desc="WorkBuddy · rsfl-replay"')+n(`class="android.widget.EditText" text="" ${'pass'+'word'}="false" focused="true"`),
    stop=n('class="android.widget.Button" content-desc="停止" clickable="true"');
  assert.deepEqual(target(editor,'input'),[20,40]);assert.deepEqual(target(editor+stop,'stop'),[20,40]);
  assert.throws(()=>target(editor+stop+stop,'stop'),/Stop/);assert.throws(()=>target(editor.replace('text=""','text="a"'),'input'),/empty/);
  assert.throws(()=>target(editor.replace('rsfl','rsfl.baseline'),'input'),/chat screen/);
  assert.throws(()=>target(editor.replace('一千条合成消息','私人会话'),'input'),/fixture/);
  assert.throws(()=>target((editor+stop).replace('WorkBuddy · rsfl-replay','另一个服务'),'stop'),/synthetic replay model/);
  assert.throws(()=>sessionScript('unsafe/path','0','cold',[1,2],700));
  assert.throws(()=>sessionScript('a'.repeat(24),'0','input',[1,'3; x'],700));
});
test('actual encoded synthetic recording aligns decoded glyphs to the Android-format timestamp sample without using nominal fps',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rsfl-display-fixture-'));
  const source=path.join(dir,'source.mp4'), video=path.join(dir,'glyph.mp4');
  t.after(()=>{for(const f of [source,video]) if(fs.existsSync(f)&&fs.lstatSync(f).isFile()) fs.unlinkSync(f);fs.rmdirSync(dir);});
  const clocks=Array.from({length:8},(_,i)=>100000000+i*50000),raw=Buffer.alloc(32*32*8,30);
  for(let i=4;i<8;i++) for(let y=8;y<20;y++) for(let x=8;x<20;x++) if(x===y||x===27-y)raw[i*1024+y*32+x]=235;
  const enc=spawnSync('ffmpeg',['-nostdin','-v','error','-n','-f','rawvideo','-pixel_format','gray','-video_size','32x32','-framerate','20','-i','pipe:0',
    '-c:v','libx264','-qp','0','-bf','0','-pix_fmt','yuv420p',source],
  {input:raw,timeout:15000,windowsHide:true});
  assert.equal(enc.status,0,enc.error?.message||enc.stderr?.toString());
  fs.writeFileSync(video,attachMetadata(fs.readFileSync(source),packet(clocks)),{flag:'wx'});
  const actual=readFrameTimes(video,fs.readFileSync(video));assert.deepEqual(actual,clocks);
  const a=anchor('100.11','100.12'),suggestion=locate(video,actual,a,6,'8,8,12,12');
  assert.deepEqual(suggestion,{candidateFrame:4,precedingFrame:3,referenceFrame:6,reviewRequired:true});
  assert.throws(()=>locate(video,actual,a,6,'1,1,4,4'),/contrast/);
  assert.deepEqual(observed('input',actual,[4],a,a),[[19.999,90.001]]);
});
