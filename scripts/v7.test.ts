import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTitan, readTitanImport, titanLine, type Quote, type Snapshot } from '../src/utils/titanSnapshot';
import { assessV7, mergeSnapshot } from '../src/utils/coreRulesV7';
import { selectedFixture, sharedScores } from '../src/utils/sharedFixtures';
import { importWorkbench } from '../src/utils/titanWorkbench';
import { buildPostMatchReview } from '../src/utils/experienceStore';
import { createQueueWriter } from '../src/utils/queuePersistence';
import { decodeArchiveJson, isCompressedArchive } from '../src/utils/archiveCodec';
import { ledger, reviewGate, scoreUpdates, settleLine, stats, studyLedger, studySignals } from '../src/utils/v7Ledger';

function sample(): Snapshot {
  const at = Date.parse('2026-01-03T12:00:00+08:00');
  const euro = Array.from({length:20},(_,i):Quote => ({
    id:String(i), name:'William Hill', open:[1.4,4,6], now:[1.3,4,6], probability:[70,20,10],
  }));
  const asian = Array.from({length:15},(_,i):Quote => ({
    id:String(i), name:'A', open:[0.98,1,0.88], now:[0.92,1,0.9],
  }));
  const goals = Array.from({length:18},(_,i):Quote => ({
    id:String(i), name:'B', open:[0.9,2.5,0.9], now:[0.86,3,0.9],
  }));
  return {id:'100',home:'主场',away:'客场',day:'2026-01-03',at,kickoff:at+4*3600000,euro,asian,goals,issues:[]};
}

test('shared queue selection and score previews require the correct fixture and never overwrite results',()=>{
  const s = sample();
  const other = {...s, id:'200',kickoff:s.kickoff+86400000,day:'2026-01-04'};
  const {items} = importWorkbench([], [s,other],s.at);
  const [item,second] = items;
  assert.equal(selectedFixture(items,structuredClone(second.data)),second);
  assert.equal(selectedFixture([item],second.data),undefined);
  assert.equal(importWorkbench(items,[s],s.at+1000).items,items);
  const entry = mergeSnapshot(undefined,s);
  const finished = s.kickoff+7200000;
  const updates = scoreUpdates([entry],s.day,'T100 1:2',finished).updates;
  const suggestions = sharedScores(updates,items,s.day,finished);
  assert.deepEqual(suggestions.review.map(r=>[r.matchedId,r.homeScore,r.awayScore]),[['titan-100',1,2]]);
  assert.equal(sharedScores(updates,[{...second,id:item.id}],s.day).review.length,0);
  const review = buildPostMatchReview(item.data,item.report!,3,0);
  const reviewed = [{...item,review,isReviewed:true}];
  assert.deepEqual(sharedScores(updates,reviewed,s.day,finished),{v7:'',review:[]});
  assert.equal(sharedScores([entry],reviewed,s.day,s.at).v7,'');
  const wrongFixture = {...review,matchData:second.data};
  assert.equal(sharedScores([entry],[{...item,review:wrongFixture,isReviewed:true}],s.day,finished).v7,'');
  const text = sharedScores([entry],reviewed,s.day,finished).v7;
  assert.deepEqual(scoreUpdates([entry],s.day,text,finished).updates[0].score,[3,0]);
  assert.equal(entry.score,undefined);
});

test('large workspaces restore from compressed storage and protect a newer write',()=>{
  const s = sample();
  const {items} = importWorkbench([], [s],s.at);
  const large = Array.from({length:120},(_,i)=>({...items[0],id:String(i)}));
  let stored:string|null = null;
  const storage = {getItem:()=>stored, setItem:(_key:string,value:string)=>{stored=value;}};
  const writer = createQueueWriter([],null);
  const raw = writer.save(storage,large)!;
  assert.ok(isCompressedArchive(raw));
  assert.equal(decodeArchiveJson(raw),JSON.stringify(large));
  const restored = createQueueWriter(large,raw);
  restored.save(storage,items);
  assert.throws(()=>writer.save(storage,[]),/最新版本/);
});

test('study groups keep both dual legs, count shared euro picks once and follow score corrections',()=>{
  const s = sample();
  s.day = '2026-12-25';
  for (const q of s.euro) {
    q.probability = [15,25,60];
    q.open = [6,4,1.8];
    q.now = [6,4,1.75];
  }
  for (const q of s.asian) q.open[1] = q.now[1] = -1;
  const e = mergeSnapshot(undefined,s);
  const pending = studyLedger(ledger([e]).samples,'new');
  assert.deepEqual(pending.pending,{away:1,dual:1,falling:0});
  assert.equal(stats(pending.union).stake,0);
  const settle = (text:string)=>scoreUpdates([e],s.day,text,s.kickoff+7200000).updates;
  const first = settle('T100 0:3\nT100 0:3');
  const home = mergeSnapshot(undefined,{...sample(),id:'101',day:'2026-12-24'});
  home.score = [1,3];
  const book = ledger([...first,home]);
  const fresh = studyLedger(book.samples,'new');
  assert.deepEqual(fresh.away,{wins:1,losses:0,pushes:0,profit:0.75});
  assert.deepEqual(fresh.dual,fresh.away);
  assert.deepEqual(fresh.union,fresh.away);
  assert.equal(fresh.overlap,1);
  assert.equal(fresh.dualOver.pushes,1);
  assert.equal(studyLedger(book.samples,'history').dual.losses,1);
  assert.equal(studyLedger(book.samples,'all').dualOver.wins,1);
  assert.deepEqual(book.euro,{wins:1,losses:1,pushes:0,profit:-0.25});
  assert.equal(book.observations.length,4);
  const corrected = scoreUpdates(first,s.day,'T100 1:0',s.kickoff+7200000).updates;
  const revised = studyLedger(ledger(corrected).samples,'new');
  assert.deepEqual(revised.union,{wins:0,losses:1,pushes:0,profit:-1});
  assert.equal(revised.dualOver.losses,1);
  for (const q of s.euro) q.probability = [10,20,70];
  assert.equal(studySignals(mergeSnapshot(undefined,s))?.away,false);
});

test('falling totals require a drop, no rises and locked main water ≤0.86, never book a real over',()=>{
  function fixture(line:number, water=0.86) {
    const s = sample();
    for (const q of s.goals) {
      q.open[1] = line;
      q.now = [water,line,0.9];
    }
    s.goals[0].open[1] += 0.25;
    return s;
  }
  const check = (s:Snapshot)=>studySignals(mergeSnapshot(undefined,s));
  const flat = fixture(3);
  flat.goals[0].open[1] = 3;
  assert.equal(check(flat),null);
  const mixed = fixture(3);
  mixed.goals[1].open[1] = 2.75;
  assert.equal(check(mixed),null);
  assert.equal(check(fixture(3,0.87)),null);
  assert.equal(check({...fixture(3),issues:['缺项']}),null);
  assert.equal(check({...fixture(3),kickoff:sample().at+7*3600000}),null);
  const entries = [2.75,3.25,3,3.5].map((line,i)=>{
    const s = fixture(line);
    s.goals[1].open = s.goals[1].now = [1.1,line+0.5,0.9];
    const e = mergeSnapshot(undefined,{...s,id:String(i)});
    if (i<3) e.score = [2,1];
    return e;
  });
  const before = structuredClone(entries);
  const book = ledger(entries);
  const study = studyLedger(book.samples,'all');
  assert.equal(study.pending.falling,1);
  assert.deepEqual(study.rows.map(r=>r.simulated),[0.43,-0.5,0,null]);
  assert.equal(stats(study.falling).hit,0.5);
  assert.equal(stats(study.falling).stake,3);
  assert.equal(stats(book.over).stake,0);
  assert.equal(stats(book.skippedOver).stake,0);
  assert.deepEqual(entries,before);
});

test('Titan percentages and signed split lines, main rows only, no imputed probabilities', () => {
  assert.equal(titanLine('-0.5/1'),-0.75);
  assert.equal(titanLine('受让平手/半球'),-0.25);
  assert.equal(titanLine('四球/四球半'),4.25);
  const section = (title:string, n:number, value:string) => '### '+title+'\n| 公司ID | 名称 | 盘口行 | 初盘 | 即时 | 即时概率 |\n|---|---|---|---|---|---|\n' +
    Array.from({length:n},(_,i)=>'| '+i+' | A | 1 | '+value+' | '+value+' | 70 / 20 / 10 |\n| '+i+' | A | 2 | - | - | - |\n').join('');
  const raw = '# 球探独立抓取\n数据时点：2026-01-03 12:00；销售日：2026-01-03\n## 1 主场 vs 客场\n球探ID：100；开赛：2026-01-03 16:00\n' +
    section('亚让',10,'0.9 / 半球/一球 / 0.96') + section('大小球',15,'0.8 / 2.5 / 1.0') + section('欧指',20,'1.4 / 4 / 6');
  const [s] = parseTitan(raw);
  assert.deepEqual(s.issues,[]);
  assert.equal(s.asian.length,10);
  assert.equal(assessV7(s).section,0);
  assert.equal(assessV7(parseTitan(raw.replaceAll('即时概率','未知'))[0]).section,5);
  assert.equal(assessV7(parseTitan(raw.replace('### 亚让','### 缺失'))[0]).section,5);
  assert.throws(()=>parseTitan(raw.replace('数据时点','无时点')));
  const next = raw.replaceAll('即时概率','即时概率（主 / 平 / 客，%）').replaceAll('\n','\r\n');
  assert.deepEqual(readTitanImport(next),{snapshots:[s],previews:[]});
  const legacy = raw.replaceAll('即时概率','未知');
  const preview = readTitanImport(legacy);
  assert.equal(preview.snapshots.length,0);
  assert.equal(preview.previews[0].euro[0].probability,undefined);
  const merged = readTitanImport('# 球探抓取合并：1场\n'+legacy.slice(legacy.indexOf('## 1')));
  assert.equal(merged.snapshots.length,0);
  assert.match(merged.previews[0].issues[0],/合并快照/);
});

test('merged backups use the latest board time per fixture and reject mismatched sources',()=>{
  const sampleMatch=sample();
  const board=(quotes:Quote[],hour:number)=>({
    companies:quotes.map(q=>({company_id:q.id,company_name:q.name,init:q.open,cur:q.now,prob_cur_source:q.probability})),
    data_source:{titan_id:'100',fetched_at:'2026-01-03 '+hour+':00'},
  });
  const boards={ouzhi:board(sampleMatch.euro,12),yazhi:board(sampleMatch.asian,13),daxiao:board(sampleMatch.goals,11)};
  const fixture={titan_id:'100',home:'主',away:'客',time:'2026-01-03 16:00',boards};
  const status='三板块核验通过';
  const file={source:'titan007',saleday:sampleMatch.day,items:[
    {titan_id:'100',status,fixture},
    {titan_id:'200',status:'空表',fixture_identity:{...fixture,titan_id:'200',boards:undefined},
      source_files:[{titan_id:'200',fetched_at:'2026-01-03 11:00'}]},
  ]};
  const read=()=>readTitanImport(JSON.stringify(file)).snapshots;
  const [first,gap]=read();
  assert.equal(first.at,sampleMatch.at+3600000);
  assert.equal(assessV7(first).section,0);
  assert.equal(assessV7(gap).section,5);
  boards.daxiao.data_source.fetched_at='2026-01-03 16:00';
  assert.equal(assessV7(read()[0]).section,5);
  boards.daxiao.data_source.titan_id='200';
  assert.throws(read,/来源场次不符/);
});

test('five and four star thresholds use distinct trend counts and unrounded means',()=>{
  const s = sample();
  s.euro.forEach((q,i)=>{q.now[0]=i<12?1.3:1.41;});
  assert.equal(assessV7(s).section,0);
  s.euro[11].now[0]=1.41;
  assert.equal(assessV7(s).pick,null);
  s.euro.forEach(q=>q.probability=[50,25,25]);
  s.euro[10].now[0]=1.4;
  assert.equal(assessV7(s).section,1);
  s.euro[9].now[0]=1.4;
  assert.equal(assessV7(s).pick,null);
  s.euro[0].now[0]=4;
  assert.match(assessV7(s).reason,/抬升/);
});

test('full-water consensus never cherry-picks split lines, grey and two-step retreats veto',()=>{
  const s=sample();
  s.asian.forEach(q=>q.now[0]=1);
  assert.equal(assessV7(s).pick,null);
  s.asian.slice(0,7).forEach(q=>q.now[1]=1.25);
  assert.equal(assessV7(s).pick,0);
  s.asian.forEach(q=>q.now=[0.85,0.75,1]);
  assert.equal(assessV7(s).pick,null);
  s.asian.forEach(q=>q.now=[0.91,0.5,1]);
  assert.equal(assessV7(s).pick,null);
});

test('draw requires the full white list, including every total and a major firm',()=>{
  const s=sample();
  s.euro.forEach(q=>{q.probability=[34,33,33];q.now[1]=2.9;});
  s.asian.forEach(q=>q.now[1]=0);
  s.goals.forEach(q=>q.now[1]=2);
  assert.equal(assessV7(s).pick,1);
  s.goals[0].now[1]=2.25;
  assert.equal(assessV7(s).pick,null);
  s.goals[0].now[1]=2;
  s.euro.forEach(q=>q.name='other');
  assert.equal(assessV7(s).pick,null);
});

test('only a strict majority rising and modal over water at most 0.86 qualifies',()=>{
  const s=sample();
  s.goals.slice(0,9).forEach(q=>q.open[1]=3);
  assert.equal(assessV7(s).over,false);
  s.goals[0].open[1]=2.5;
  assert.equal(assessV7(s).over,true);
  s.goals[0].now[0]=0.87;
  assert.equal(assessV7(s).over,false);
  s.goals.forEach(q=>q.now=[0.5,2,0.5]);
  assert.equal(assessV7(s).over,false);
});

test('observation, duplicate, late revision gates, locked and unconfirmed in-play cases',()=>{
  const s=sample();
  const early=mergeSnapshot(undefined,{...s,at:s.at-3*3600000});
  assert.equal(early.decision.section,4);
  const locked=mergeSnapshot(early,s);
  assert.equal(locked.decision.section,0);
  assert.equal(mergeSnapshot(locked,s).snapshot,s);
  const late=structuredClone(s);
  late.at+=3600000;
  late.euro.forEach(q=>q.now[0]=1.5);
  late.asian.slice(0,5).forEach(q=>q.now[1]=0.5);
  assert.equal(mergeSnapshot(locked,late).decision.pick,0);
  late.asian[5].now[1]=0.5;
  assert.equal(mergeSnapshot(locked,late).changed,true);
  late.asian.forEach(q=>q.now=[1.04,1,0.9]);
  assert.equal(mergeSnapshot(locked,late).decision.pick,null);
  const live = {...late,at:s.kickoff};
  assert.equal(mergeSnapshot(early,live).decision.section,5);
  assert.equal(mergeSnapshot(locked,live).decision.pick,0);
});

test('incomplete files accept full data but in-play exclusions cannot roll back into observation',()=>{
  const s=sample();
  const missing=mergeSnapshot(undefined,{...s,issues:['缺少即时概率']});
  assert.equal(mergeSnapshot(missing,s).decision.section,0);
  const live=mergeSnapshot(undefined,{...s,at:s.kickoff,issues:['已开赛或封盘']});
  const early={...s,at:s.at-3*3600000};
  assert.equal(mergeSnapshot(live,early).decision.section,5);
  assert.equal(mergeSnapshot(live,s).decision.section,0);
  assert.throws(()=>mergeSnapshot(missing,{...s,home:'另一队'}),/冲突/);
  const settled={...mergeSnapshot(undefined,s),score:[1,0] as [number,number]};
  assert.deepEqual(mergeSnapshot(settled,live.snapshot).score,[1,0]);
});

test('read 90-minute scores only, even with a missing regulation field and a populated final score',()=>{
  const s=sample();
  const e=mergeSnapshot(undefined,s);
  const fromTable=(row:string)=>scoreUpdates([e],s.day,
    '| 球探ID | 全场比分 | 90分钟比分 | 点球 |\n'+row,s.kickoff+7200000).updates;
  assert.equal(fromTable('| T100 | 3:2 | | 5:3 |').length,0);
  assert.deepEqual(fromTable('| T100 | 3:2 | 2:2 | 5:3 |')[0].score,[2,2]);
  assert.equal(fromTable('| T101 | 3:2 | 2:2 | 5:3 |').length,0);
});

test('ambiguous team names require an explicit ID and inconsistent IDs never fall back to names',()=>{
  const s=sample();
  const entries=[s,{...s,id:'101'}].map(row=>mergeSnapshot(undefined,row));
  const read=(text:string)=>scoreUpdates(entries,s.day,text,s.kickoff+7200000).updates;
  assert.equal(read('主场 3:0 客场').length,0);
  assert.equal(read('T101 3:0')[0].snapshot.id,'101');
  const header='| 球探ID | 主队 | 比分 | 客队 | 状态 |\n';
  assert.equal(read(header+'| T101 | 主场 | 1:0 | 客场 | 进行中 |').length,0);
  assert.equal(read(header+'| T101 | 其他球队 | 1:0 | 客场 | 完场 |').length,0);
});

test('90-minute settlement is per match, separate from reference and from skipped lines',()=>{
  const s=sample();
  const e=mergeSnapshot(undefined,s);
  const rows=scoreUpdates([e],s.day,'T100 2:1\n主场 2:1 客场\nT100 5:3 点球',s.kickoff+7200000).updates;
  const book=ledger(rows);
  assert.equal(book.settled,1);
  assert.equal(book.euro.wins,1);
  assert.equal(book.over.pushes,1);
  assert.equal(stats(book.over).hit,null);
  assert.equal(stats(book.over).roi,0);
  assert.equal(book.reference.pushes,1);
  assert.equal(settleLine(-0.25,0.9),-0.5);
  assert.equal(settleLine(0.25,0.9),0.45);
  assert.throws(()=>scoreUpdates([e],s.day,'T100 2:0\nT100 2:1',s.kickoff+7200000));
  assert.equal(scoreUpdates([e],s.day,'T100 1:1',s.at).updates.length,0);
  assert.equal(scoreUpdates([e],'2026-01-04','T100 1:1').updates.length,0);
  const table = '| 开赛 | 对阵 | 比分 | 点球 |\n| 18:00 | 主场 vs 客场 | 2:2 | 3:4 |';
  const finished=s.kickoff+7200000;
  assert.deepEqual(scoreUpdates([e],s.day,table,finished).updates[0].score,[2,2]);
  const normal = '| 主队 | 常规时间 | 客队 | 点球 |\n| 主场 | 1:1 | 客场 | 5:3 |';
  assert.deepEqual(scoreUpdates([e],s.day,normal,finished).updates[0].score,[1,1]);
  assert.throws(()=>scoreUpdates([e],s.day,'# 1 月 4 日销售日赛果\n'+normal),/销售日不符/);
  assert.equal(scoreUpdates([e],s.day,normal.replace('常规时间','加时比分'),finished).updates.length,0);
  const many=Array.from({length:60},(_,i)=>({...rows[0],snapshot:{...s,id:String(i),day:'2026-01-0'+(i%3+1)}}));
  assert.equal(ledger(many).eligible,true);
  assert.equal(ledger(many.slice(0,59)).eligible,false);
  assert.match(reviewGate({wins:1,losses:3,pushes:1,profit:-0.1},true),/^满足/);
  assert.match(reviewGate({wins:1,losses:3,pushes:0,profit:0},true),/^未/);
});
