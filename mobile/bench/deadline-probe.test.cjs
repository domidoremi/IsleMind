'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process'),path=require('node:path');
const {command,parse}=require('./deadline-probe.cjs');
const head='Number of display frames : 64\n';
const row=(t,e,a,changes={})=>`MATCH
    Token: ${t}
    Is Buffer?: ${changes.buffer??1}
    Owner Pid : ${changes.pid??3245}
    Layer ID : ${changes.layer??149}
    Present State : ${changes.state??'Presented'}
    Prediction State : ${changes.pred??'Valid'}
    Present delta: ${changes.delta??'1.000000'}
    Expected | 15.20 | 25.30 | ${e}
    Actual   | N/A   | 34.50 | ${a}
`;
test('uses only presentation timestamps, not the render deadline, interval time or absolute delta sign',()=>{
  const result=parse(head+row(12,'40.00','40.00',{delta:'0.000000'})+row(13,'49.00','48.00')+
    row(14,'50.00','51.00')+row(15,'55.00','55.00',{delta:'0.000003'}),'3245');
  assert.equal(result.status,'partial-pairs');assert.equal(result.onTime,2);assert.equal(result.missed,1);assert.equal(result.roundedTie,1);
  assert.deepEqual(result.recentPresentedMissPercentBounds,[25,50]);assert.equal(result.deadlineMissPercent,null);
});
test('reports absence rather than zero misses on API31 buffers without valid predictions; excludes dropped and bufferless records',()=>{
  const s=parse(head+row(-1,'0.00','25.00',{pred:'None'})+row(1,'30.00','35.00',{state:'Dropped'})+
    row(2,'40.00','41.00',{buffer:0})+row(3,'50.00','N/A'),'3245');
  assert.equal(s.status,'no-classifiable-present-pair');assert.equal(s.noValidPrediction,1);assert.equal(s.noPresentationPair,1);
  assert.equal(s.recentPresentedMissPercentBounds,null);assert.equal(s.dropped,1);assert.equal(s.nonBuffer,1);
  assert.equal(parse(head,'3245').status,'no-presented-target-buffer');assert.equal(parse('Permission Denial','3245').status,'unsupported-or-denied');
});
test('only unique own layer and buffer tokens form even a ring summary; different windows must not be pooled',()=>{
  const own=row(8,'30.00','31.00');
  for(const other of [row(8,'45.00','46.00'),row(9,'35.00','34.00',{layer:150}),row(10,'45.00','46.00',{pid:9})]) {
    assert.equal(parse(head+own+other,'3245').status,'ambiguous-owner-layer-or-token');
  }
  assert.equal(parse(head+own+row(9,'45.00','46.00',{state:'Unknown'}),'3245').recentPresentedMissPercentBounds,null);
  const one=parse(head+own,'3245');assert.equal(one.status,'pairs-in-recent-ring');assert.deepEqual(one.recentPresentedMissPercentBounds,[100,100]);
  assert.throws(()=>command("layer'; false; #"));
});
test('device-side POSIX filter discards lookalike surfaces, other sessions and display-frame times',t=>{
  const git=process.platform==='win32'?spawnSync('git',['--exec-path'],{encoding:'utf8',windowsHide:true}):null;
  const sed=git?.status===0?path.resolve(git.stdout.trim(),'../../../usr/bin/sed.exe'):'sed';
  if(spawnSync(sed,['--version'],{windowsHide:true}).error?.code==='ENOENT') return t.skip('No local sed implementation');
  const name='SurfaceView[com.islemind.rsfl/com.islemind.rsfl.MainActivity](BLAST)#17';
  const filter=command(name).match(/sed -n -E '([\s\S]+)'$/)[1];
  const a=row(12,'43.00','45.00').replace('MATCH',`    Layer - TX - ${name} [*] `);
  const fake=row(999,'77.00','78.00').replace('MATCH',`    Layer - ${name.replace('rsfl/','rsfl.baseline/')}`);
  const raw=head+`Display Frame 2\nPresent delta: 999.000000\n${fake}${a}${fake}Display Frame 3\nExpected | N/A | N/A | 999.99\n`;
  const result=spawnSync(sed,['-n','-E',filter],{input:raw,encoding:'utf8',windowsHide:true});
  assert.equal(result.status,0,result.stderr);assert.doesNotMatch(result.stdout,/rsfl|999|77\.00/);
  const parsed=parse(result.stdout,'3245');assert.equal(parsed.matchedRecords,1);assert.equal(parsed.missed,1);
});
