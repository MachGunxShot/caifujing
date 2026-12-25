import { calculateSalesDate } from './salesDayUtils';

export type Triple = [number, number, number];
export type Quote = { id: string; name: string; open: Triple; now: Triple; probability?: Triple };
export type Snapshot = {
  id: string; home: string; away: string; day: string; kickoff: number; at: number;
  euro: Quote[]; asian: Quote[]; goals: Quote[]; issues: string[];
};

function instant(value: string) {
  const text = String(value || '').trim().replace(' ', 'T');
  if (!/^20\d\d-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?$/.test(text)) return NaN;
  const date = new Date(text.slice(0,10) + 'T00:00:00Z');
  if (!Number.isFinite(+date) || date.toISOString().slice(0,10) !== text.slice(0,10)) return NaN;
  return Date.parse(/Z|[+-]\d\d:\d\d$/.test(text) ? text : text + '+08:00');
}

const chinese = ['平手','半球','一球','球半','两球','两球半','三球','三球半','四球','四球半','五球','五球半','六球','六球半','七球','七球半','八球'];
function numeric(value: unknown) {
  const raw = String(value ?? '').trim().replace(/%$/, '');
  return /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : NaN;
}

// Titan's sign is positive for a home favourite, unlike the legacy calculator.
export function titanLine(value: unknown): number {
  const raw = String(value ?? '').replace(/\s/g,'').replace(/／/g,'/');
  const sign = /^(?:受|客让|-)/.test(raw) ? -1 : 1;
  const parts = raw.replace(/^(受让?|主让|客让|[-+])/, '').replace('平半','平手/半球').replace('半一','半球/一球')
    .split('/').map(token => chinese.includes(token) ? chinese.indexOf(token) / 2 : numeric(token));
  if (parts.length > 2 || (parts.length === 2 && Math.abs(parts[0] - parts[1]) !== 0.5)) return NaN;
  const line = parts.length === 1 ? parts[0] : (parts[0] + parts[1]) / 2;
  return Number.isInteger(line * 4) ? sign * line : NaN;
}

type SourceRow = {
  company_id?: string; cid?: string; name?: string; company_name?: string;
  init?: unknown[]; cur?: unknown[]; prob_cur_source?: unknown[];
  is_main?: boolean; pan_index?: number; initial_valid?: boolean; current_valid?: boolean;
};
type Board = { companies?: SourceRow[] };
type Fixture = {
  titan_id: string; home: string; away: string; time?: string; match_time?: string;
  identity_verified?: boolean; status?: string; is_live?: boolean; closed?: boolean;
  boards?: { ouzhi?: Board; yazhi?: Board; daxiao?: Board };
};

function readBoard(board: Board | undefined, kind: '欧指' | '亚指' | '大小球', issues: string[]) {
  const rows: Quote[] = [];
  const seen = new Set<string>();
  const cap = { 欧指: 20, 亚指: 15, 大小球: 18 }[kind];
  const european = kind === '欧指';
  function triple(fields?: unknown[]): Triple {
    if (!Array.isArray(fields) || fields.length !== 3) return [NaN, NaN, NaN];
    return [numeric(fields[0]), european ? numeric(fields[1]) : titanLine(fields[1]), numeric(fields[2])];
  }
  for (const row of board?.companies || []) {
    if (seen.size >= cap) break;
    if (row.is_main === false || Number(row.pan_index ?? 1) !== 1) continue;
    const id = String(row.cid ?? row.company_id ?? '').trim();
    if (!id || seen.has(id)) {
      issues.push(kind + '机构编号缺失或重复');
      continue;
    }
    seen.add(id);
    const open = triple(row.init);
    const now = triple(row.cur);
    const invalid = [open, now].some(prices => prices.some(v => !Number.isFinite(v)) ||
      (european ? prices.some(v => v <= 1) : prices[0] <= 0 || prices[2] <= 0 || (kind === '大小球' && prices[1] <= 0)));
    if (invalid || row.initial_valid === false || row.current_valid === false) {
      issues.push(kind + '报价缺失或无效');
      continue;
    }
    const quote: Quote = { id, name: row.company_name || row.name || id, open, now };
    if (european) {
      const prob = triple(row.prob_cur_source);
      if (prob.some(p => !(p > 0 && p < 100)) || Math.abs(prob[0]+prob[1]+prob[2]-100) > 0.1) {
        issues.push('缺少有效即时概率，请用配套球探数据.json');
      } else quote.probability = prob;
    }
    rows.push(quote);
  }
  if (european && rows.length !== 20) issues.push('欧指有效 ' + rows.length + '/20 家');
  if (kind === '亚指' && rows.length < 10) issues.push('亚指有效 ' + rows.length + ' 家，少于 10 家');
  if (kind === '大小球' && !rows.length) issues.push('缺大小球主展示行');
  return rows;
}

function snapshot(f: Fixture, at: number, day: string): Snapshot {
  const issues: string[] = [];
  const kickoff = instant(f.match_time || f.time || '');
  if (!/^\d+$/.test(String(f.titan_id)) || !f.home?.trim() || !f.away?.trim()) throw Error('缺少球探 ID 或对阵，无法核对场次');
  if (f.identity_verified === false) issues.push('赛事身份未核验');
  if (!Number.isFinite(kickoff)) issues.push('开赛时间缺失或无效');
  if (at >= kickoff || f.is_live || f.closed || /滚球|已开赛|封盘|完场|进行中|中场|live|closed|finished/i.test(f.status || '')) issues.push('已开赛或封盘');
  const euro = readBoard(f.boards?.ouzhi, '欧指', issues);
  const asian = readBoard(f.boards?.yazhi, '亚指', issues);
  const goals = readBoard(f.boards?.daxiao, '大小球', issues);
  return { id: String(f.titan_id), home:f.home.trim(), away:f.away.trim(), day, kickoff, at,
    euro, asian, goals, issues: [...new Set(issues)] };
}

function splitTriple(text = '') {
  const parts = text.trim().split(/\s*[/／]\s*/);
  return parts.length < 3 ? [] : [parts[0], parts.slice(1,-1).join('/'), parts.at(-1)!];
}
const cells = (line: string) => line.trim().slice(1,-1).split('|').map(s => s.trim());

function markdown(text: string) {
  const stamp = text.match(/(?:数据时点|抓取时间|快照时间)[：:]\s*([^\n；。]+)/)?.[1];
  const fetched_at = stamp?.split(/\s+至\s+|\s+~\s+/).at(-1)?.trim();
  const saleday = text.match(/销售日[：:]\s*(20\d\d-\d\d-\d\d)/)?.[1];
  const fixtures: Fixture[] = [];
  for (const part of text.split(/^##\s+/m).slice(1)) {
    const title = part.split('\n')[0].match(/^(?:【?\d+[】.、]?\s*)?(.+?)\s+vs\.?\s+(.+)$/i);
    const id = part.match(/球探(?:赛事)?ID[：:]\s*(\d+)/i)?.[1];
    if (!id && !title) continue;
    if (!title || !id) throw Error('无法核对球探场次标题或 ID');
    const boards = { ouzhi: { companies: [] as SourceRow[] }, yazhi: { companies: [] as SourceRow[] }, daxiao: { companies: [] as SourceRow[] } };
    for (const section of part.split(/^###\s+/m).slice(1)) {
      const key = /^欧指/.test(section) ? 'ouzhi' : /^亚[让指盘]/.test(section) ? 'yazhi' : /^大小球/.test(section) ? 'daxiao' : null;
      if (!key) continue;
      const table = section.split('\n').filter(line => /^\s*\|.*\|\s*$/.test(line)).map(cells);
      const header = table[0] || [];
      const p = header.findIndex(s => s.includes('即时概率'));
      const first = header.findIndex(s => /^初盘|^初始/.test(s));
      const latest = header.findIndex(s => /^即时(?!概率|凯利|返还)/.test(s));
      if (first < 0 || latest < 0) continue;
      for (const row of table.slice(1)) {
        if (!/^(1|主|主展示行)$/.test(row[2])) continue;
        boards[key].companies.push({ cid:row[0], name:row[1], init:splitTriple(row[first]), cur:splitTriple(row[latest]),
          prob_cur_source: p >= 0 ? splitTriple(row[p]) : undefined });
      }
    }
    fixtures.push({ titan_id:id, home:title[1], away:title[2], time:part.match(/(?:实际)?开赛[：:]\s*(20\d\d-\d\d-\d\d[ T]\d\d:\d\d(?::\d\d)?)/)?.[1],
      status:part.match(/(?:状态|赛况)[：:]\s*([^\n；]+)/)?.[1], boards });
  }
  return { source:'titan007', fetched_at, saleday, fixtures };
}

export function isTitanFile(text: string) {
  return /球探(?:赛事)?ID[：:]\s*\d+|^\s*#\s*球探.*抓取|"source"\s*:\s*"titan007"/im.test(text);
}

export function parseTitan(text: string): Snapshot[] {
  const raw = text.trim();
  if (!raw.startsWith('{') && !isTitanFile(raw)) throw Error('仅支持球探逐家快照，请检查数据源');
  const data = raw.startsWith('{') ? JSON.parse(raw) : markdown(raw);
  if (data.source !== 'titan007' || !Array.isArray(data.fixtures) || !data.fixtures.length) throw Error('未识别到球探逐家快照，请选择抓取.md 或球探数据.json');
  const at = instant(data.fetched_at);
  if (!Number.isFinite(at)) throw Error('缺少有效数据时点，已暂停导入');
  const ids = new Set<string>();
  return data.fixtures.map((f: Fixture) => {
    const day = data.saleday || calculateSalesDate(f.match_time || f.time, at).salesDate;
    if (!Number.isFinite(instant(day + ' 00:00'))) throw Error('销售日无效');
    const record = snapshot(f, at, day);
    if (ids.has(record.id)) throw Error('同一快照中球探 ID 重复，已暂停导入');
    ids.add(record.id);
    return record;
  });
}
