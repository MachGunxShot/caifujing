import type { BatchMatchItem, FullMatchData } from '../types/fortuneActuary';
import type { Quote, Snapshot } from './titanSnapshot';
import { compareEarlyVsLateConfidence, generateActuarialRuleReport } from './actuaryEngine';
import { sealQueuePrediction, snapshotKickoff } from './predictionSnapshot';

// The legacy workbench has one price per market. Average only companies quoting
// the modal line at that instant. In a tie keep the first line in source order.
type Phase = 'open' | 'now';
function mean(rows: Quote[], phase: Phase, index: number, offset = 0) {
  return Number((offset + rows.reduce((n,q)=>n+q[phase][index],0)/rows.length).toFixed(4));
}

function main(rows: Quote[], phase: Phase) {
  const counts = new Map<number,number>();
  for (const q of rows) counts.set(q[phase][1],(counts.get(q[phase][1]) ?? 0)+1);
  const [line] = [...counts].sort((a,b)=>b[1]-a[1])[0];
  const group = rows.filter(q=>q[phase][1]===line);
  // Titan stores net water. The legacy inputs use decimal returns including stake.
  return { line, first:mean(group,phase,0,1), last:mean(group,phase,2,1) };
}

const beijing = (at:number) => new Date(at+8*3600000).toISOString().slice(0,16).replace('T',' ');
const handicap = (line:number) => line < 0 ? '+'+Math.abs(line) : String(-line);

export function workbenchIssue(s:Snapshot) {
  if (!Number.isFinite(s.kickoff)) return '无开赛时间';
  if (s.at >= s.kickoff) return '采集时已开赛';
  const missing = [!s.euro.length && '欧指',!s.asian.length && '亚指',!s.goals.length && '大小球'].filter(Boolean);
  if (missing.length) return '缺少'+missing.join('、');
  // V4 can derive its own probabilities. Never invent V7 source probabilities.
  return s.issues.find(reason=>!reason.startsWith('缺少有效即时概率') &&
    !reason.startsWith('缺少采集时间') && !/^欧指有效 |^亚指有效 |^(欧指|亚指|大小球)报价缺失或无效$/.test(reason)) || '';
}

export function toWorkbench(s:Snapshot): FullMatchData {
  const issue = workbenchIssue(s);
  if (issue) throw Error('T'+s.id+' · '+issue);
  const a = main(s.asian,'open'), b = main(s.asian,'now');
  const x = main(s.goals,'open'), y = main(s.goals,'now');
  const prices = (phase:Phase) => [0,1,2].map(i=>mean(s.euro,phase,i));
  const [earlyWin,earlyDraw,earlyLoss] = prices('open');
  const [lateWin,lateDraw,lateLoss] = prices('now');
  return {
    matchInfo:{
      homeTeam:s.home, awayTeam:s.away, league:'', matchTime:beijing(s.kickoff),
      marketStory:'球探 T'+s.id+' · '+(Number.isFinite(s.at)?beijing(s.at):'采集时间未知')+
        ' · 有效欧指 '+s.euro.length+' 家均赔 · 亚指 '+s.asian.length+' 家、大小球 '+s.goals.length+' 家按主盘取均水'+
        (s.issues.some(r=>r.includes('报价缺失或无效'))?' · 已剔除无效报价':''),
    },
    euroOdds:{earlyWin,earlyDraw,earlyLoss,lateWin,lateDraw,lateLoss},
    asianHandicap:{
      earlyHandicap:handicap(a.line), earlyHomeOdds:a.first, earlyAwayOdds:a.last,
      lateHandicap:handicap(b.line), lateHomeOdds:b.first, lateAwayOdds:b.last,
    },
    overUnder:{
      earlyLine:String(x.line), earlyOverOdds:x.first, earlyUnderOdds:x.last,
      lateLine:String(y.line), lateOverOdds:y.first, lateUnderOdds:y.last,
    },
  };
}

// Use the time the legacy model actually ran for its prediction record.
// The source timestamp only orders captures, never backdates a historical replay.
export function importWorkbench(queue:BatchMatchItem[], snapshots:Snapshot[], now=Date.now()) {
  const items = [...queue];
  const byId = new Map(items.map((item,i)=>[item.id,i]));
  const byFixture = new Map<string,number>();
  const key = (home:string,away:string,time:string)=>JSON.stringify([home.trim(),away.trim(),time]);
  items.forEach(({data:{matchInfo:m}},i)=>byFixture.set(key(m.homeTeam,m.awayTeam,m.matchTime),i));
  const skipped:string[] = [];
  let added=0, updated=0, kept=0, first:BatchMatchItem | undefined;
  for (const s of snapshots) {
    const reason = workbenchIssue(s);
    if (reason) { skipped.push('T'+s.id+' '+reason); continue; }
    const data = toWorkbench(s);
    const id = 'titan-'+s.id;
    const fixture = key(s.home,s.away,data.matchInfo.matchTime);
    const index = byId.get(id) ?? byFixture.get(fixture);
    const prior = index === undefined ? undefined : items[index];
    const at = Number.isFinite(s.at) ? s.at : undefined;
    if (prior && index !== undefined) {
      const m = prior.data.matchInfo;
      if (m.homeTeam.trim()!==s.home || m.awayTeam.trim()!==s.away || m.matchTime!==data.matchInfo.matchTime) {
        skipped.push('T'+s.id+' 与已有对阵或开赛时间冲突');
        continue;
      }
      const started = (snapshotKickoff(prior.data) ?? s.kickoff) <= now;
      if (prior.id!==id || started || prior.isLocked || prior.isReviewed || prior.finalScore ||
          prior.predictionSnapshot || at===undefined || at <= (prior.titanAt ?? 0)) {
        if (started && !prior.isLocked) items[index] = { ...sealQueuePrediction(prior,now), isLocked:true };
        kept++;
        first ??= items[index];
        continue;
      }
      data.matchInfo.homeProfile = m.homeProfile;
      data.matchInfo.awayProfile = m.awayProfile;
      data.matchInfo.league = m.league;
    }
    const report = generateActuarialRuleReport(data);
    const earlyData = prior?.earlyDataSnapshot ?? prior?.data;
    const earlyReport = prior?.earlyReportSnapshot ?? prior?.report;
    const item:BatchMatchItem = {
      id, data, report, sourceName:'球探 T'+s.id, titanAt:at, status:'done',
      timestamp:now, marketRecordedAt:now,
      ...(s.kickoff<=now ? {isLocked:true,lockedReason:'历史回放，非赛前预测'} : {}),
      ...(prior ? {earlyDataSnapshot:earlyData,earlyReportSnapshot:earlyReport} : {}),
      confidenceShift:compareEarlyVsLateConfidence(data,earlyReport,report,earlyData),
    };
    if (index === undefined) {
      byFixture.set(fixture,items.length);
      byId.set(id,items.length);
      items.push(item);
      added++;
    } else {
      items[index] = item;
      updated++;
    }
    if (added+updated===1) first = item;
  }
  const unchanged = items.length === queue.length && items.every((item,i)=>item===queue[i]);
  return { items:unchanged ? queue : items, first, added, updated, kept, skipped };
}
