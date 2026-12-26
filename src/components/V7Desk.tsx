import React, { useEffect, useMemo, useState } from 'react';
import { FileUp, ClipboardCheck } from 'lucide-react';
import { readTitanImport, type Snapshot } from '../utils/titanSnapshot';
import { outcomes, sections, summary, watches, type Entry } from '../utils/coreRulesV7';
import { auditThrough, ledger, mergeBatch, reviewGate, scoreUpdates, settleEntry, stats, studyLedger, studySignals, type StudyRange, type Track } from '../utils/v7Ledger';
import { v7Archive } from '../utils/v7Archive';

const button = 'rounded-lg border border-slate-700 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-800 disabled:opacity-40 cursor-pointer';
const panel = 'rounded-xl border border-slate-800 bg-slate-900/80 p-4';
const pct = (n: number | null) => n == null ? '—' : (100*n).toFixed(1) + '%';
const unit = (n: number) => (n > 0 ? '+' : '') + n.toFixed(3) + 'u';
const clock = (stamp: number) => stamp ? new Date(stamp + 8*3600000).toISOString().slice(5,16).replace('T',' ') : '时间缺失';

function Balance({ title, track }: { title:string; track:Track }) {
  const value = stats(track);
  return <div className={panel}>
    <div className="text-xs text-slate-400">{title}</div>
    <div className="mt-2 text-lg font-semibold tabular-nums">{track.wins}/{value.count} · {pct(value.hit)}</div>
    <div className="mt-1 text-sm text-teal-300">{unit(track.profit)} · ROI {pct(value.roi)}</div>
    <div className="mt-1 text-xs text-slate-400">{value.stake} 笔 · 走水 {track.pushes}</div>
  </div>;
}

const studyNames = { away:'四星客胜', dual:'双信号', falling:'零升档低水大球' };
const studyKeys = ['away','dual','falling'] as const;
const ranges = { new:'新增', history:'历史', all:'全部' };
const skipEffect = (profit:number) => profit > 0 ? '少赚 ' + unit(profit) : '净省 ' + unit(-profit);
const studyLabel = (flags:Record<keyof typeof studyNames,boolean>) =>
  studyKeys.filter(key=>flags[key]).map(key=>studyNames[key]).join(' · ');

function StudyPanel({ samples, day }: { samples:ReturnType<typeof ledger>['samples']; day:string | null }) {
  const [range,setRange] = useState<StudyRange>('new');
  const [expanded,setExpanded] = useState(false);
  const [filter,setFilter] = useState<keyof typeof studyNames | 'all'>('all');
  const [limit,setLimit] = useState(20);
  const active = day === null ? range : day > auditThrough ? 'new' : 'history';
  const book = useMemo(()=>studyLedger(samples,active),[samples,active]);
  const rows = useMemo(()=>expanded ? book.rows.filter(row=>filter === 'all' || row[filter])
    .sort((a,b)=>b.entry.snapshot.kickoff-a.entry.snapshot.kickoff) : [],[book,filter,expanded]);
  const dual = stats(book.dualOver);
  const union = stats(book.union);
  return <section className={panel + ' space-y-3 text-xs leading-5'}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-sm font-semibold">三组观察 · {day === null ? '累计' : day ? day+' · '+ranges[active] : '当日'} <span className="ml-1 text-xs font-normal text-amber-300">不影响 V7 定盘和正式盈亏</span></h2>
      {day === null && <div className="flex rounded-lg bg-slate-950 p-1">
        {(['new','history','all'] as const).map(key=><button key={key} aria-pressed={range===key}
          className={'cursor-pointer rounded-md px-3 py-1 ' + (range===key?'bg-teal-900 text-teal-100':'text-slate-400 hover:text-white')}
          onClick={()=>{setRange(key);setLimit(20);}}>{ranges[key]}</button>)}
      </div>}
    </div>
    <p className="text-slate-400">按本机档案的销售日划分，历史截至 {auditThrough}，之后计入新增。锁单后标记，核销后统计。每笔 1u，走水只计入 ROI 分母。</p>
    <div className="grid gap-3 md:grid-cols-3">
      {studyKeys.map(key=>{
        const t = book[key], value = stats(t);
        return <div key={key} className="rounded-lg bg-slate-950/70 p-3 tabular-nums">
          <h3 className="flex flex-wrap justify-between gap-1 font-semibold text-teal-300">
            {studyNames[key]}<span className="font-normal text-slate-400">{value.stake} 已结 · {book.pending[key]} 待结</span>
          </h3>
          <p className="text-slate-400">{key==='away'?'常规四星区选客胜':key==='dual'?'同场选胜平负和大球，主看胜平负':'至少一家降档，主盘大球均水 ≤ 0.86'}</p>
          <p className="mt-2">{key==='falling'?'模拟追大':'胜平负'} · {t.wins} 中 / {t.losses} 失 / {t.pushes} 走</p>
          <p className="my-1 flex flex-wrap items-baseline gap-x-3">
            <strong className="text-lg">{pct(value.hit)}</strong>
            <span className={t.profit<0?'text-rose-300':'text-teal-300'}>{unit(t.profit)} · ROI {pct(value.roi)}</span>
          </p>
          {key!=='falling' && <p className="text-slate-300">若跳过胜平负 · 避黑 {t.losses} / 误杀 {t.wins} · {skipEffect(t.profit)}</p>}
          {key==='dual' && <p className="text-slate-400">同场大球 {book.dualOver.wins}/{dual.count} · {pct(dual.hit)} · {unit(book.dualOver.profit)} · 走 {book.dualOver.pushes}</p>}
          {key==='falling' && <p className="text-slate-400">只模拟正式跳过的大球，按锁单主盘和均水结算。</p>}
        </div>;
      })}
    </div>
    <p>前两组已结胜平负重叠 {book.overlap} 场，去重后 {union.stake} 笔 · {pct(union.hit)} · {unit(book.union.profit)} · 若都跳过{skipEffect(book.union.profit)}</p>
    <details className="border-t border-slate-800 pt-2" onToggle={e=>setExpanded(e.currentTarget.open)}>
      <summary className="cursor-pointer text-teal-300">观察明细 · {book.rows.length} 场（含待结）</summary>
      <select aria-label="筛选观察组" className={button + ' my-2 bg-slate-900'} value={filter}
        onChange={e=>{setFilter(e.target.value as typeof filter);setLimit(20);}}>
        <option value="all">所有观察组</option>
        {studyKeys.map(key=><option key={key} value={key}>{studyNames[key]}</option>)}
      </select>
      {!rows.length && <p className="text-slate-400">当前范围暂无符合条件的场次。</p>}
      {rows.slice(0,limit).map(row=>{
        const {snapshot:s,decision:d,score} = row.entry;
        const goals = row.simulated ?? row.over;
        return <div key={s.id} className="flex flex-wrap justify-between gap-x-3 border-t border-slate-800 py-2">
          <div>{s.day} · T{s.id} · {s.home} {score?.join(' : ') || 'vs'} {s.away}
            <p className="text-slate-400">{studyLabel(row)}</p></div>
          <div className="tabular-nums">
            {(row.away || row.dual) && d.market && d.pick!=null && <p>{outcomes[d.pick]} @ {d.market[d.pick].price.toFixed(3)} · {row.euro==null?'待结':unit(row.euro)}</p>}
            {(row.dual || row.falling) && d.market && <p>{row.falling?'模拟大':'大'} {d.total} @ {d.overWater.toFixed(3)} · {goals==null?'待结':unit(goals)}</p>}
          </div>
        </div>;
      })}
      {rows.length>limit && <button className={button} onClick={()=>setLimit(limit+20)}>查看更多（{limit}/{rows.length}）</button>}
    </details>
  </section>;
}

function OddsPreview({ snapshot:s }: { snapshot:Snapshot }) {
  const average = (key:'open'|'now',i:number) =>
    (s.euro.reduce((sum,row) => sum+row[key][i],0)/s.euro.length).toFixed(3);
  return <article className={panel + ' space-y-1 text-sm'}>
    <strong>{s.home} vs {s.away} · T{s.id}</strong>
    <p className="text-xs text-slate-400">{clock(s.at)} 快照 · 有效欧指 {s.euro.length} 家 · 亚指 {s.asian.length} 家 · 大小球 {s.goals.length} 家</p>
    {s.euro.length>0 && <p>欧赔均值　{outcomes.map((name,i)=>name+' '+average('open',i)+' → '+average('now',i)).join('　')}</p>}
    <p className="text-xs text-amber-300">{s.issues.join(' · ')}</p>
  </article>;
}

function Fixture({ entry }: { entry: Entry }) {
  const { snapshot:s, decision:d, score, note } = entry;
  const result = settleEntry(entry);
  const signals = studySignals(entry);
  const net = (n?: number | null) => n == null ? '' : ' · ' + unit(n);
  return <article className={panel + ' space-y-2 text-sm break-words'}>
    <div className="flex flex-wrap items-center justify-between gap-1">
      <strong>{s.home} {score ? score.join(' : ') : 'vs'} {s.away}</strong>
      <span className="text-xs text-slate-400">T{s.id} · {clock(s.kickoff)} 开赛 · {d.window}</span>
    </div>
    {d.market ? <>
      <p><span className="text-slate-400">1x2 首选　</span>{d.pick === null ? '跳过 · ' + d.reason + '（参考 ' + outcomes[d.side] + '）' :
        outcomes[d.pick] + ' @ ' + d.market[d.pick].price.toFixed(3) + (d.pick === 1 ? ' · 平局白名单' : '')}{net(result?.euro)}</p>
      <p><span className="text-slate-400">亚指滤网　</span>{d.block || '实盘休眠'} · {d.startLine} → {d.line}
        {d.reference && ' · 同源参考 ' + (d.side === 0 ? s.home : s.away) + ' 让 ' + Math.abs(d.line) + ' @ ' + d.water.toFixed(3)}{net(result?.reference)}</p>
      <p><span className="text-slate-400">大小球 A　</span>{d.over ? '大 ' + d.total : '跳过'} · 升档 {d.rising}/{s.goals.length} · 大球均水 {d.overWater.toFixed(3)}{net(result?.over)}</p>
      {signals && <p className="text-xs text-teal-300">仅观察 · {studyLabel(signals)}</p>}
      <details className="text-xs leading-6 text-slate-400">
        <summary className="cursor-pointer text-teal-300">核验明细 · {clock(s.at)} 快照 · {note}</summary>
        {d.market.map((t,i) => <p key={i}>{outcomes[i]} {t.probability.toFixed(2)}% · {t.open.toFixed(3)} → {t.price.toFixed(3)} · 降 / 平 / 升 {t.down} / {t.flat} / {t.up}</p>)}
        <p>亚指主盘 {d.consensus}/{s.asian.length} · 让方均水 {d.water.toFixed(3)} · 满水 {d.high} 家 · 大小球主盘 {d.total}</p>
        <p>平局核验 · 主力平赔 ≤2.90 {d.lowDraw?'是':'否'} · 最高大小球盘口 {d.maxGoals} · 小球均水 {d.underWater.toFixed(3)} · 平手或浅盘满水 {d.shallow?'是':'否'}</p>
        {d.watch.map((on,i) => on && <p key={i}>观察 · {watches[i]}</p>)}
      </details>
      {result && <p className="text-xs text-amber-300">{result.attribution}
        {result.missedEuro != null && ' · 胜平负' + (result.missedEuro > 0 ? '踏空' : '避黑')}
        {result.missedOver != null && ' · 大小球' + (result.missedOver > 0 ? '踏空' : result.missedOver < 0 ? '避黑' : '走水')}</p>}
    </> : <p className="text-amber-300">{d.reason}{note !== d.reason && ' · ' + note}</p>}
  </article>;
}

type DeskProps = {
  initialText:string;
  consume:()=>void;
  day:string;
  setDay:(day:string)=>void;
  onWorkbench:(snapshots:Snapshot[],target:'report'|'batch')=>void;
};
export default function V7Desk({ initialText, consume, day, setDay, onWorkbench }: DeskProps) {
  const [entries,setEntries] = useState<Entry[]>([]);
  const [message,setMessage] = useState('');
  const [pending,setPending] = useState(false);
  const [input,setInput] = useState('');
  const [mode,setMode] = useState<'snapshot'|'score'>('snapshot');
  const [preview,setPreview] = useState<Entry[]>([]);
  const [oddsPreview,setOddsPreview] = useState<Snapshot[]>([]);
  const [limit,setLimit] = useState(30);
  const days = useMemo(() => [...new Set(entries.map(e => e.snapshot.day))].sort().reverse(),[entries]);
  const selected = days.includes(day) ? day : days[0] || '';
  const rows = useMemo(() => entries.filter(e => e.snapshot.day === selected)
    .sort((a,b) => a.decision.section - b.decision.section || a.snapshot.kickoff - b.snapshot.kickoff),[entries,selected]);
  const totals = useMemo(() => ledger(entries),[entries]);
  const daily = useMemo(() => ledger(rows),[rows]);
  const [all,setAll] = useState(true);
  const books = all ? totals : daily;
  const [changes,setChanges] = useState<Entry[]>([]);
  const [base,setBase] = useState<Map<string,Entry>>(new Map());
  const [previewLimit,setPreviewLimit] = useState(30);
  const error = (e:unknown) => setMessage(e instanceof Error ? e.message : '档案操作失败，请检查存储空间');
  function reset() { setPreview([]); setOddsPreview([]); setMessage(''); setInput(''); }
  useEffect(() => {
    let live = true;
    v7Archive().then(data => { if (live) setEntries(data); }).catch(error);
    return () => { live = false; };
  }, []);
  async function importFile(text: string) {
    setPending(true);
    setOddsPreview([]);
    setChanges([]);
    try {
      const { snapshots, previews:incomplete } = readTitanImport(text);
      setOddsPreview(incomplete);
      setPreviewLimit(30);
      setPreview([]);
      setMode('snapshot');
      if (!snapshots.length) {
        setMessage('原始数据不完整，本次仅预览，未修改定盘和复盘档案。');
        return;
      }
      const latest = snapshots.map(s => s.day).sort().at(-1)!;
      let imported: Entry[] = [];
      const data = await v7Archive(previous => {
        imported = mergeBatch(previous,snapshots);
        return imported;
      });
      setEntries(data);
      setDay(latest);
      setLimit(30);
      const importedAt = new Map(snapshots.map(s => [s.id,s.at]));
      setChanges(imported.filter(e => e.changed && importedAt.get(e.snapshot.id) === e.snapshot.at));
      const locked = imported.filter(e => e.decision.section < 4).length;
      const early = imported.filter(e => e.decision.section === 4).length;
      const notes = [...new Set(imported.map(e=>e.note).filter(n => /重复|旧时点|保留|隔离/.test(n)))];
      setMessage(['已核对 ' + imported.length + ' 场，定盘 ' + locked + ' 场，观察 ' + early + ' 场，剥离 ' + (imported.length-locked-early) + ' 场',...notes].join(' · '));
      setInput('');
    } catch (e) { error(e); }
    finally { setPending(false); }
  }
  useEffect(() => {
    if (initialText) { consume(); void importFile(initialText); }
  },[initialText]);

  function previewScores(text:string) {
    setInput(text);
    setPreview([]);
    try {
      const { updates, unmatched } = scoreUpdates(entries,selected,text);
      setBase(new Map(rows.map(row=>[row.snapshot.id,row])));
      setPreviewLimit(30);
      setPreview(updates);
      setMessage('匹配 ' + updates.length + ' 场，未匹配或不可核销 ' + unmatched + ' 条。请核对常规时间比分。');
    } catch (e) { error(e); }
  }
  async function confirmScores() {
    setPending(true);
    try {
      const data = await v7Archive(current => {
        const index = new Map(current.map(row => [row.snapshot.id,row]));
        return preview.map(row => {
          const id = row.snapshot.id;
          if (JSON.stringify(index.get(id)) !== JSON.stringify(base.get(id))) throw Error('档案已更新，请刷新后重新核对比分');
          return row;
        });
      });
      setEntries(data);
      setMessage('已按 90 分钟赛果核销 ' + preview.length + ' 场');
      setPreview([]);
      setInput('');
    } catch(e) { error(e); }
    finally { setPending(false); }
  }

  return <div className="mx-auto max-w-5xl space-y-5 text-slate-100">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-xl font-bold">V7 定盘与复盘</h1>
        <p className="mt-1 text-xs text-slate-400">北京时间 · 球探逐家快照 · 每笔 1.00u · 亚指独立留档</p></div>
      {!!days.length && <select aria-label="V7 销售日" className={button + ' bg-slate-900'} value={selected} disabled={pending}
        onChange={e=>{setDay(e.target.value); reset(); setLimit(30); setChanges([]);}}>
        {days.map(day=><option key={day} value={day}>{day} 销售日</option>)}</select>}
    </div>
    <section className={panel + ' space-y-3'}>
      <div className="flex flex-wrap gap-2">
        <button className={button + (mode === 'snapshot' ? ' bg-teal-900' : '')} onClick={()=>{setMode('snapshot');reset();}}><FileUp className="mr-2 inline size-4"/>早晚盘对撞</button>
        <button className={button + (mode === 'score' ? ' bg-teal-900' : '')} onClick={()=>{setMode('score');reset();}}><ClipboardCheck className="mr-2 inline size-4"/>赛果核销</button>
      </div>
      <p className="text-xs leading-5 text-slate-400">{mode === 'snapshot' ? '直接上传新版抓取.md 或球探数据.json。缺少 JSON 时，也可从 snapshots/titan007/ 同批次目录选择 capture.json 或合并快照.json。相同场次自动对撞，超过 6 小时仅观察。' :
        '仅核销所选销售日的完赛比分，含补时，不含加时和点球。可上传赛果.md，或逐行输入 T球探编号 2:1、主队 2:1 客队。'}</p>
      <div className="flex flex-wrap gap-2">
        <label className={button + ' bg-emerald-500 !text-slate-950'}>{mode === 'snapshot' ? '导入球探快照' : '读取赛果文件'}
          <input type="file" className="sr-only" accept={mode === 'snapshot'?'.json,.md':'.md,.txt'} disabled={pending}
            onChange={async e=>{
              const file=e.target.files?.[0]; e.target.value='';
              if (!file) return;
              try {
                const text=await file.text();
                if (mode === 'snapshot') await importFile(text); else previewScores(text);
              } catch(e) { error(e); }
            }}/></label>
        <button className={button} disabled={pending || !input.trim()} onClick={()=>mode === 'snapshot' ? importFile(input) : previewScores(input)}>{mode === 'snapshot'?'导入粘贴内容':'预览核销'}</button>
      </div>
      <textarea className="w-full rounded-lg bg-slate-950 p-3 text-xs" rows={3} aria-label="V7 导入内容" value={input}
        placeholder={mode === 'snapshot'?'也可粘贴球探快照原文':'每行一场，例如 T3120478 2:1'} onChange={e=>{setInput(e.target.value);setPreview([]);setOddsPreview([]);setMessage('');}}/>
      {message && <p role="status" className="text-sm text-amber-300">{message}</p>}
      {!!oddsPreview.length && <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-amber-300">原始报价 · {oddsPreview.length} 场不参与 V7 定盘和入账</h2>
          <button className={button} onClick={()=>onWorkbench(oddsPreview,'batch')}>用旧版分析预览场次</button>
        </div>
        {oddsPreview.slice(0,previewLimit).map(s=><OddsPreview key={s.id} snapshot={s}/>)}
        {oddsPreview.length>previewLimit && <button className={button} onClick={()=>setPreviewLimit(previewLimit+30)}>查看更多报价</button>}
      </div>}
      {!!preview.length && <div className="space-y-2 text-xs">
        {preview.slice(0,previewLimit).map(e=><p key={e.snapshot.id}>T{e.snapshot.id} · {e.snapshot.home} vs {e.snapshot.away} · {base.get(e.snapshot.id)?.score?.join(':') || '待结'} → {e.score?.join(':')}</p>)}
        {preview.length>previewLimit && <button className={button} onClick={()=>setPreviewLimit(previewLimit+30)}>查看更多比分（{previewLimit}/{preview.length}）</button>}
        <button disabled={pending} className={button} onClick={confirmScores}>确认 90 分钟比分并核销全部 {preview.length} 场</button>
      </div>}
    </section>
    {!!rows.length && <div className="flex flex-wrap items-center gap-2 rounded-xl border border-teal-900/60 bg-teal-950/20 p-3 text-xs">
      <div className="mr-auto">
        <h2 className="font-semibold text-teal-300">旧版工作台 · {selected}</h2>
        <p className="mt-1 text-slate-400">复制当日盘赔到旧版队列，按旧版规则独立分析。比分、定盘和盈亏留在 V7。</p>
      </div>
      <button disabled={pending} className={button} onClick={()=>onWorkbench(rows.map(e=>e.snapshot),'report')}>三维测谎</button>
      <button disabled={pending} className={button} onClick={()=>onWorkbench(rows.map(e=>e.snapshot),'batch')}>批量矩阵</button>
    </div>}
    <div className="flex flex-wrap justify-between gap-2 text-sm">
      <h2 className="font-semibold">{all?'V7 累计':'本销售日'} · 已核销 {books.settled} 场</h2>
      <button className="text-teal-300" onClick={()=>setAll(!all)}>{all?'查看当日账':'查看累计账'}</button>
    </div>
    <div className="grid gap-3 sm:grid-cols-3">
      <Balance title="胜平负 · 实盘" track={books.euro}/><Balance title="大小球 A · 实盘" track={books.over}/>
      <Balance title="亚指休眠 · 仅参考" track={books.reference}/>
    </div>
    <StudyPanel samples={books.samples} day={all?null:selected}/>
    <details className={panel + ' text-xs leading-6 text-slate-300'}>
      <summary className="cursor-pointer font-semibold">周期复审 · {totals.settled}/60 场 · {totals.days}/3 个销售日 · {totals.eligible?'可双向校验':'冻结观察中'}</summary>
      <p>胜率剔除走水，ROI 按全部下注笔数计算。半赢、半输按半注盈亏。违纪黑单 {books.violations} 场 · 方差黑单 {books.variance} 场。</p>
      {[books.skippedEuro,books.skippedOver].map((t,i)=><p key={i}>{i?'大小球':'胜平负'}跳过 · 避黑 {t.losses} / 踏空 {t.wins} / 走水 {t.pushes} · 净止损 {unit(-t.profit)}</p>)}
      <h3 className="mt-3 font-bold text-teal-300">累计观察池 · 净拦黑至少 2 笔且净止损为正才可升级</h3>
      {totals.observations.map((t,i)=><p key={i}>{watches[i]} · 拦黑 {t.losses} / 误杀 {t.wins} / 走水 {t.pushes} · 净止损 {unit(-t.profit)} · {reviewGate(t,totals.eligible)}</p>)}
      <p className="mt-3 text-slate-400">母版历史摘要（不重复入账）· 第 18–20 期已核销 43 场 / 3 期。胜平负 8/10，−0.179u。大小球 1 走水，0.000u。休眠参考 4/7，+0.954u。第 21 期原文 6 场待结。上方仅统计本机逐场 V7 档案。</p>
    </details>
    {!!changes.length && <section className={panel}><h2 className="mb-2 font-semibold">本次实质改判</h2>
      {changes.map(e=><p className="text-xs" key={e.snapshot.id}>{e.snapshot.home} vs {e.snapshot.away} · {e.previous} → {summary(e.decision)} · {e.note}</p>)}</section>}
    {!rows.length && <p className="text-center text-sm text-slate-400">导入首份快照后，这里将按星级、专项、跳过和剥离分组显示。旧版档案可从复盘进化查看。</p>}
    {sections.map((label,i)=>{
      const group = rows.filter(e=>e.decision.section===i);
      const visible = rows.slice(0,limit).filter(e=>e.decision.section===i);
      if (!visible.length) return null;
      return <section key={label} className="space-y-3">
        <h2 className="font-bold text-teal-300">{label} · {group.length} 场</h2>
        {visible.map(e=><Fixture key={e.snapshot.id} entry={e}/>)}
      </section>;
    })}
    {rows.length>limit && <button className={button} onClick={()=>setLimit(limit+30)}>加载更多（{limit}/{rows.length}）</button>}
  </div>;
}
