import { assessV7, mergeSnapshot, summary, type Entry } from './coreRulesV7';
import type { Snapshot } from './titanSnapshot';

const empty = () => ({ wins:0, losses:0, pushes:0, profit:0 });
export type Track = ReturnType<typeof empty>;
export function stats(track: Track) {
  const count = track.wins + track.losses;
  const stake = count + track.pushes;
  return { count, stake, hit:count ? track.wins / count : null, roi:stake ? track.profit / stake : null };
}

export function settleLine(margin: number, price: number) {
  if (margin === 0) return 0;
  const weight = Math.abs(margin) === 0.25 ? 0.5 : 1;
  return weight * (margin > 0 ? price : -1);
}

export function settleEntry(entry: Entry) {
  const { decision:d, score, snapshot } = entry;
  if (!score || !d.market) return null;
  const diff = score[0]-score[1];
  const outcome = diff > 0 ? 0 : diff < 0 ? 2 : 1;
  const euro = d.pick ?? d.side;
  const profit = outcome === euro ? d.market[euro].price - 1 : -1;
  const goals = settleLine(score[0]+score[1]-d.total,d.overWater);
  const asian = settleLine((d.side === 0 ? diff : -diff)-Math.abs(d.line), d.water);
  const loss = (d.pick !== null && profit < 0) || (d.over && goals < 0);
  const check = loss ? assessV7(snapshot) : d;
  const compliant = summary(check) === summary(d) && check.section === d.section;
  return {
    euro:d.pick !== null ? profit : null, over:d.over ? goals : null,
    reference:d.reference ? asian : null, missedEuro:d.pick === null ? profit : null,
    missedOver:d.overCandidate && !d.over ? goals : null,
    attribution:loss ? (compliant ? '方差黑单' : '违纪黑单') : '',
  };
}

function record(track: Track, net: number | null) {
  if (net === null) return;
  if (net > 0) track.wins++;
  else if (net < 0) track.losses++;
  else track.pushes++;
  track.profit += net;
}

// The audit used results through this sales day. Keep subsequent validation separate.
export const auditThrough = '2026-12-24';

export function studySignals({ decision:d, snapshot }: Entry) {
  if (!d.market) return null;
  const away = d.section === 1 && d.pick === 2;
  const dual = d.pick !== null && d.over;
  const falling = !d.over && d.rising === 0 && d.overWater <= 0.86 &&
    snapshot.goals.some(q => q.now[1] < q.open[1]);
  return away || dual || falling ? { away, dual, falling } : null;
}

function studyRow(entry: Entry, result: ReturnType<typeof settleEntry>) {
  const flags = studySignals(entry);
  const { decision:d, score } = entry;
  if (!flags || !d.market) return null;
  const simulated = flags.falling && score ? settleLine(score[0]+score[1]-d.total,d.overWater) : null;
  return { ...flags, entry, euro:result?.euro ?? null, over:result?.over ?? null, simulated };
}

type StudyRow = NonNullable<ReturnType<typeof studyRow>>;
export type StudyRange = 'new' | 'history' | 'all';

export function studyLedger(samples: StudyRow[], range: StudyRange) {
  const away = empty(), dual = empty(), dualOver = empty(), falling = empty(), union = empty();
  const rows = samples.filter(({entry}) => range === 'all' || (entry.snapshot.day > auditThrough) === (range === 'new'));
  let overlap = 0;
  const pending = { away:0, dual:0, falling:0 };
  for (const row of rows) {
    if (!row.entry.score) {
      if (row.away) pending.away++;
      if (row.dual) pending.dual++;
      if (row.falling) pending.falling++;
      continue;
    }
    if (row.away) record(away,row.euro);
    if (row.dual) {
      record(dual,row.euro);
      record(dualOver,row.over);
    }
    if (row.away && row.dual) overlap++;
    if (row.away || row.dual) record(union,row.euro);
    if (row.falling) record(falling,row.simulated);
  }
  return { away, dual, dualOver, falling, union, overlap, pending, rows };
}

export function ledger(entries: Entry[]) {
  const euro = empty(), over = empty(), reference = empty(), skippedEuro = empty(), skippedOver = empty();
  const observations = [empty(),empty(),empty(),empty()];
  const samples: StudyRow[] = [];
  const days = new Set<string>();
  let settled = 0, violations = 0, variance = 0;
  for (const entry of entries) {
    const result = settleEntry(entry);
    const d = entry.decision;
    const sample = studyRow(entry,result);
    if (sample) samples.push(sample);
    if (!result || !d.market) continue;
    settled++;
    days.add(entry.snapshot.day);
    record(euro,result.euro);
    record(over,result.over);
    record(reference,result.reference);
    record(skippedEuro,result.missedEuro);
    record(skippedOver,result.missedOver);
    if (result.attribution === '违纪黑单') violations++;
    if (result.attribution === '方差黑单') variance++;
    d.watch.forEach((enabled,i) => {
      if (enabled) record(observations[i], i === 2 ? result.missedOver : i === 0 ? result.missedEuro : result.euro);
    });
  }
  return { euro, over, reference, skippedEuro, skippedOver, observations, samples, settled, days:days.size,
    eligible:days.size >= 3 && settled >= 60, violations, variance };
}

export function reviewGate(track: Track, eligible: boolean) {
  if (!eligible) return '观察中';
  return track.losses - track.wins >= 2 && -track.profit > 1e-8 ? '满足拦截净增与收益门槛' : '未满足升级门槛';
}

export function mergeBatch(entries: Entry[], snapshots: Snapshot[]) {
  const byId = new Map(entries.map(row => [row.snapshot.id,row]));
  const changes: Entry[] = [];
  for (const s of snapshots) {
    const entry = mergeSnapshot(byId.get(s.id),s);
    changes.push(entry);
    byId.set(s.id,entry);
  }
  return changes;
}

export function scoreUpdates(entries: Entry[], day: string, raw: string, now = Date.now()) {
  const stamp = raw.match(/(?:销售日\s*[：:·]?\s*|归入\s*)(?:(20\d\d)\s*[-年]\s*)?(\d{1,2})\s*[-月]\s*(\d{1,2})\s*日?/) ||
    raw.match(/(?:(20\d\d)\s*[-年]\s*)?(\d{1,2})\s*[-月]\s*(\d{1,2})\s*日?\s*销售日/);
  if (stamp) {
    const [year, month, date] = day.split('-').map(Number);
    if ((stamp[1] && Number(stamp[1]) !== year) || Number(stamp[2]) !== month || Number(stamp[3]) !== date) {
      throw Error('赛果文件与所选销售日不符，请切换销售日后再核销');
    }
  }
  const byId = new Map<string, Entry>();
  const byTeams = new Map<string, Entry | null>();
  const teamsKey = (home:string,away:string) => JSON.stringify([home,away]);
  for (const entry of entries) {
    const s = entry.snapshot;
    if (s.day !== day || entry.decision.section >= 4) continue;
    byId.set(s.id,entry);
    const key = teamsKey(s.home,s.away);
    // Team-only matching must be unique even if a match was rescheduled.
    byTeams.set(key,byTeams.has(key) ? null : entry);
  }
  const updates = new Map<string, Entry>();
  let header: string[] = [];
  let unmatched = 0;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let id = '', home = '', away = '', score = '';
    if (line.startsWith('|')) {
      const cols = line.slice(1,-1).split('|').map(s => s.trim());
      if ((cols.includes('主队') && cols.includes('客队')) || cols.includes('对阵') || cols.includes('球探ID')) {
        header = cols;
        continue;
      }
      if (!header.length || /^[-: ]+$/.test(cols[0])) continue;
      const value = (...names: string[]) => cols[header.findIndex(name => names.includes(name))] || '';
      home = value('主队'); away = value('客队');
      if (value('对阵')) {
        const teams = value('对阵').split(/\s+(?:vs\.?|对阵)\s+/i);
        if (teams.length !== 2) { unmatched++; continue; }
        [home,away] = teams;
      }
      if (/改期|推迟|取消|中断|未完|滚球|待定|延期|进行中|中场|未开赛/.test(line)) { unmatched++; continue; }
      const normal = ['90分钟比分','90分钟','常规时间','常规时间比分'];
      if (header.some(name => normal.includes(name))) score = value(...normal);
      else if (!/加时|点球|半场/.test(line)) score = value('比分','全场比分');
      const code = value('球探ID') || value('场次','编号').match(/^T(\d+)$/i)?.[1];
      id = code?.replace(/^T/i,'') || '';
    } else {
      if (/加时|点球|半场|改期|推迟|取消|中断|未完|滚球|待定|延期/.test(line)) continue;
      const m = line.match(/^(?:T?(\d+)\s+|(.+?)\s+)(\d{1,2}\s*[:：-]\s*\d{1,2})(?:\s+(.+))?$/i);
      if (!m) continue;
      [,id,home,score,away] = m;
    }
    const pair = score.match(/^(\d{1,2})\s*[:：-]\s*(\d{1,2})$/);
    if (!pair) { unmatched++; continue; }
    const entry = id ? byId.get(id) : byTeams.get(teamsKey(home,away));
    if (!entry || (home && home !== entry.snapshot.home) || (away && away !== entry.snapshot.away) ||
        now < entry.snapshot.kickoff + 90*60000) { unmatched++; continue; }
    const key = entry.snapshot.id;
    const previous = updates.get(key);
    const result: [number,number] = [Number(pair[1]),Number(pair[2])];
    if (previous && previous.score?.join('-') !== result.join('-')) throw Error('同一比赛存在冲突比分 T' + key);
    updates.set(key,{ ...entry, score:result });
  }
  return { updates:[...updates.values()], unmatched };
}
