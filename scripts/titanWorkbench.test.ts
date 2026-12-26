import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHandicapValue } from '../src/utils/actuaryEngine';
import { parseQueueBackup } from '../src/utils/importValidation';
import { readTitanImport, type Snapshot } from '../src/utils/titanSnapshot';
import { importWorkbench, toWorkbench, workbenchIssue } from '../src/utils/titanWorkbench';
import { sealQueuePrediction } from '../src/utils/predictionSnapshot';
import { mergeSnapshot } from '../src/utils/coreRulesV7';

function sample():Snapshot {
  const section = (name:string,a:string,b:string,c:string,d:string)=>
    '### '+name+'\n| 公司ID | 名称 | 盘口行 | 初盘 | 即时 |\n|---|---|---|---|---|\n'+
    [a,b,c,d].map((row,i)=>'| '+i+' | A | 1 | '+row+' |\n').join('');
  const md = '# 球探独立抓取\n数据时点：2026-12-25 22:00；销售日：2026-12-25\n'+
    '## 1 甲队 vs 乙队\n球探ID：301；开赛：2026-12-26 01:30\n'+
    section('欧指','2/3/4 | 2.2/3/4','2/3/4 | 2/3/4','2/3/4 | 2.1/3/4','2/3/4 | 1/3/4')+
    section('亚让','0.8/0.75/1 | 0.8/-0.5/1','0.9/0.75/1 | 1/-0.5/0.9',
      '1/0.5/1 | 1/0/1','1/0/1 | 1/0.5/1')+
    section('大小球','1/2.5/1 | 0.88/2.75/1','1/2.5/1 | 0.84/2.75/1',
      '1/3/1 | 1/3/1','1/3/1 | 1/3/1');
  const {snapshots,previews} = readTitanImport(md);
  assert.equal(snapshots.length,0);
  return previews[0];
}

test('older MD works without quoted probabilities, averages valid rows by main line and flips Titan sign',()=>{
  const s = sample(), before = structuredClone(s);
  const m = toWorkbench(s);
  assert.equal(m.matchInfo.matchTime,'2026-12-26 01:30');
  assert.match(m.matchInfo.marketStory,/有效欧指 3 家/);
  assert.equal(m.euroOdds.lateWin,2.1);
  assert.equal(parseHandicapValue(m.asianHandicap.earlyHandicap),-0.75);
  assert.equal(parseHandicapValue(m.asianHandicap.lateHandicap),0.5);
  assert.equal(m.asianHandicap.earlyHomeOdds,1.85);
  assert.equal(m.asianHandicap.lateAwayOdds,1.95);
  assert.equal(m.overUnder.earlyLine,'2.5');
  assert.equal(m.overUnder.lateLine,'2.75');
  assert.equal(m.overUnder.lateOverOdds,1.86);
  assert.equal(mergeSnapshot(undefined,s).decision.section,5);
  assert.deepEqual(s,before);
});

test('no synthetic markets, unverified events or live odds, partial batches remain usable',()=>{
  const s = sample();
  assert.match(workbenchIssue({...s,asian:[],goals:[]}),/亚指、大小球/);
  assert.throws(()=>toWorkbench({...s,issues:['赛事身份未核验']}));
  assert.throws(()=>toWorkbench({...s,at:s.kickoff}));
  const r = importWorkbench([], [s,{...s,id:'302',euro:[]}],s.at);
  assert.equal(r.added,1);
  assert.equal(r.skipped.length,1);
  assert.equal(r.items[0].report?.ruleVersion,'v4');
  assert.deepEqual(parseQueueBackup(JSON.stringify(r.items)),JSON.parse(JSON.stringify(r.items)));
});

test('deduplicate by fixture, respect older or locked versions, keep captures independent of V7',()=>{
  const s = sample(), late = {...s,at:s.at+60000};
  const {items} = importWorkbench([], [s],s.at);
  const next = importWorkbench(items,[late],late.at);
  assert.equal(next.updated,1);
  assert.equal(next.first?.earlyDataSnapshot,items[0].data);
  assert.equal(importWorkbench(next.items,[s,late],late.at).kept,2);
  assert.equal(importWorkbench(next.items,[{...s,home:'其他'}],late.at).skipped.length,1);
  assert.equal(importWorkbench(next.items,[{...s,id:'400',kickoff:s.kickoff+86400000}],late.at).added,1);
  const locked = sealQueuePrediction(items[0],s.at+1000,true);
  assert.ok(locked.predictionSnapshot);
  assert.equal(importWorkbench([locked],[late],late.at).first,locked);
  assert.equal(importWorkbench([{...items[0],isReviewed:true}],[late],late.at).kept,1);
  const replay = importWorkbench([], [s],s.kickoff+3600000).first!;
  assert.equal(replay.isLocked,true);
  assert.equal(sealQueuePrediction(replay,s.kickoff+7200000,true).predictionSnapshot,undefined);
});
