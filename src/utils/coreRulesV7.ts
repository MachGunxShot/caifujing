import type { Quote, Snapshot } from './titanSnapshot';

type Side = 0 | 2;
export const outcomes = ['主胜','平局','客胜'] as const;
export const sections = ['五星核心区','常规四星区','单维专项出击区','三线全跳过避坑区','早盘观察','剥离区'];
export const watches = ['五星胜赔抬升','四星 8 比 7 高档满水','追大水位超限','平局白名单'];
const round = (v: number) => Math.round(v * 1e8) / 1e8;
const mean = (rows: Quote[], get: (row: Quote) => number) => round(rows.reduce((s,row) => s + get(row), 0) / rows.length);
const avg = (rows: Quote[], side: number, field: 'open' | 'now' = 'now') => mean(rows, row => row[field][side]);

function mode(rows: Quote[], field: 'open' | 'now') {
  const counts = new Map<number, number>();
  for (const row of rows) counts.set(row[field][1], (counts.get(row[field][1]) || 0) + 1);
  const line = [...counts].sort((a,b) => b[1]-a[1])[0][0];
  return { line, rows: rows.filter(row => row[field][1] === line) };
}

function trend(rows: Quote[], side: number) {
  const down = rows.filter(q => q.now[side] < q.open[side]).length;
  const up = rows.filter(q => q.now[side] > q.open[side]).length;
  return { open:avg(rows,side,'open'), price:avg(rows,side), down, up, flat:rows.length-down-up,
    probability:mean(rows,q => q.probability![side]) };
}

export function assessV7(s: Snapshot) {
  if (s.issues.length || s.at >= s.kickoff || !Number.isFinite(s.kickoff)) return { section:5, window:'剥离', reason:s.issues.join(' · ') || '开赛时间异常' } as const;
  const hours = (s.kickoff - s.at) / 3600000;
  if (hours > 6) return { section:4, window:'早盘观察', reason:'距开赛超过 6 小时，等待新快照' } as const;
  const { euro, asian, goals } = s;
  const market = [0,1,2].map(i => trend(euro,i));
  const side: Side = market[0].probability >= market[2].probability ? 0 : 2;
  const t = market[side];
  const first = mode(asian,'open');
  const main = mode(asian,'now');
  const sign = side === 0 ? 1 : -1;
  const change = (main.line - first.line) * sign;
  const favourite = main.line < 0 ? 2 : 0;
  const water = avg(main.rows,favourite);
  const high = asian.filter(q => q.now[favourite] >= 1).length;
  const full = main.line !== 0 && main.rows.length === asian.length &&
    Math.abs(main.line) >= Math.abs(first.line) && water >= 1 && high >= 0.8 * asian.length;
  const grey = main.line !== 0 && Math.sign(first.line) === Math.sign(main.line) &&
    Math.abs(first.line) - Math.abs(main.line) === 0.25 && water <= 0.85;
  const block = full ? '共识盘满水拦截' : grey ? '退半档低水拦截' : '';
  const total = mode(goals,'now');
  const rising = goals.filter(q => q.now[1] > q.open[1]).length;
  const overWater = avg(total.rows,0);
  const overCandidate = rising > goals.length / 2;
  const over = overCandidate && overWater <= 0.86;
  const lowDraw = euro.some(q => /威廉|立博|澳彩|澳门|香港马会|william hill|ladbrokes|macauslot|hk jockey|hong kong jockey/i.test(q.name) && q.now[1] <= 2.9);
  const maxGoals = Math.max(...goals.map(q => q.now[1]));
  const underWater = avg(goals,2);
  const shallow = asian.every(q => q.now[1] === 0 || (Math.abs(q.now[1]) === 0.25 && q.now[q.now[1] > 0 ? 0 : 2] >= 1));
  const draw = market[1].price <= 2.95 && lowDraw && maxGoals <= 2 &&
    (underWater <= 0.9 || total.line <= 1.75) && shallow;
  const five = t.probability >= 70;
  const reason = block || (t.probability < 50 ? '双方胜率不足 50%' :
    t.price > t.open ? '目标胜赔均值抬升' :
    five && t.down + t.flat < 12 ? '降平不足 12 家' :
    !five && t.down < 10 ? '下调不足 10 家' :
    five && change <= -0.5 ? '退盘至少两档' :
    !five && change < 0 ? '未守盘' : '');
  const pick = !reason ? side : !block && draw ? 1 : null;
  const aligned = main.line * sign > 0 && (change > 0 || (change === 0 && water < avg(first.rows,side,'open')));
  const reference = !block && aligned && t.probability >= 50 && t.price <= t.open && t.down >= 10 &&
    water <= (t.probability >= 75 && t.price < t.open ? 0.96 : 0.92);
  const section = pick === side ? (five ? 0 : 1) : pick === 1 || over ? 2 : 3;
  const higher = asian.filter(q => (q.now[1]-first.line) * sign === 0.25);
  const split = asian.length === 15 && [7,8].includes(higher.length) &&
    higher.every(q => q.now[side] >= 1) && asian.every(q => [0,0.25].includes((q.now[1]-first.line)*sign));
  return { section, window:hours > 4 ? '准主力窗' : hours < 1 ? '终盘' : '主力窗',
    reason:pick === null ? reason : '', pick, side, market, block, reference, water, line:main.line, startLine:first.line,
    over, overCandidate, rising, overWater, total:total.line, high, consensus:main.rows.length,
    lowDraw, maxGoals, underWater, shallow,
    watch:[five && t.price > t.open, section === 1 && split, overCandidate && !over, pick === 1] };
}

export type Decision = ReturnType<typeof assessV7>;
export type Entry = {
  snapshot: Snapshot; decision: Decision; lastAt: number; note: string;
  score?: [number, number]; previous?: string; changed?: boolean;
};
export function summary(d: Decision) {
  if (!d.market) return d.window;
  return [d.pick == null ? '跳过' : outcomes[d.pick], d.reference ? '参考 ' + d.line : '休眠',
    d.over ? '大 ' + d.total : '跳过'].join(' / ');
}

function revision(old: Snapshot, next: Snapshot) {
  const before = new Map(old.asian.map(row => [row.id, row]));
  const pairs = next.asian.flatMap(row => {
    const prior = before.get(row.id);
    return prior ? [{ prior, row }] : [];
  });
  for (const dir of [1,-1]) {
    const shifts = pairs.filter(({prior,row}) => (row.now[1] - prior.now[1]) * dir >= 0.25).length;
    if (shifts >= 6) return shifts + ' 家同向跨档';
  }
  if (!pairs.length) return '';
  for (const side of [0,2]) {
    const delta = round(avg(next.euro,side) - avg(old.euro,side));
    const water = mean(pairs.map(p => p.row),q => q.now[side] - before.get(q.id)!.now[side]);
    if (Math.abs(delta) >= 0.12 && Math.abs(water) >= 0.12 && delta * water > 0) return '欧亚同向达到 0.12 / 12 点';
  }
  return '';
}

export function mergeSnapshot(old: Entry | undefined, s: Snapshot): Entry {
  const decision = assessV7(s);
  const fresh: Entry = { snapshot:s, decision, lastAt:s.at, note:decision.section < 4 ? '赛前锁定' : decision.reason };
  if (!old) return fresh;
  const prior = old.snapshot;
  if (prior.day !== s.day || prior.home !== s.home || prior.away !== s.away) throw Error('球探 ID 对应的销售日或球队冲突 ' + s.id);
  if (old.score) return { ...old, changed:false, note:'已核销，保留原判' };
  // An excluded row never constitutes a lock. A valid pre-match source may fill that gap.
  const fillGap = old.decision.section === 5 && (decision.section < 4 ||
    (decision.section === 4 && s.at === old.lastAt && !prior.issues.includes('已开赛或封盘')));
  if (s.at <= old.lastAt && !fillGap) {
    return { ...old, changed:false, note:s.at === old.lastAt ? '重复时点，暂停对撞' : '旧时点，保留原判' };
  }
  if (old.decision.section >= 4) {
    if (old.decision.section === 4 && decision.section === 5 && s.at < prior.kickoff && !s.issues.includes('已开赛或封盘')) {
      return { ...old, note:'晚盘残缺，保留观察 · ' + decision.reason };
    }
    if (decision.section < 4) fresh.note = '进入定盘窗，按新快照锁定';
    return fresh;
  }
  if (decision.section === 5 || s.at >= prior.kickoff) return { ...old, note:'隔离晚盘，保留赛前锁单 · ' + (decision.reason || '已开赛') };
  const gate = decision.section === 4 ? '' : revision(prior,s);
  if (!gate) return { ...old, lastAt:s.at, note:'未达改判门槛，保留原判' };
  const previous = summary(old.decision);
  return { ...fresh, previous, changed:previous !== summary(decision) || old.decision.section !== decision.section,
    note:gate + ' · 已复核' };
}
