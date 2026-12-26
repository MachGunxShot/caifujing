import React, { useMemo, useState } from 'react';
import type { Entry } from '../utils/coreRulesV7';
import type { Snapshot } from '../utils/titanSnapshot';
import { workbenchIssue } from '../utils/titanWorkbench';

type Props = {
  entries:Entry[];
  loaded:boolean;
  empty:boolean;
  preferredDay:string;
  onImport:(snapshots:Snapshot[])=>void;
};

export function WorkbenchArchive({entries,loaded,empty,preferredDay,onImport}:Props) {
  const [open,setOpen] = useState(empty);
  const [day,setDay] = useState('');
  const days = useMemo(()=>[...new Set(entries.map(e=>e.snapshot.day))].sort().reverse(),[entries]);
  const selected = days.includes(day) ? day : days.includes(preferredDay) ? preferredDay : days[0];
  const rows = useMemo(()=>entries.filter(e=>e.snapshot.day===selected).map(e=>e.snapshot)
    .sort((a,b)=>a.kickoff-b.kickoff),[entries,selected]);
  const count = useMemo(()=>rows.filter(s=>!workbenchIssue(s)).length,[rows]);
  if (!open) return <button type="button" onClick={()=>setOpen(true)}
    className="cursor-pointer text-xs font-semibold text-teal-300 hover:underline">从 V7 档案载入</button>;
  return <div className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
    {(!loaded ? '正在读取本机档案…' : !days.length ? '本机暂无 V7 档案，可直接导入抓取文件。' : <>
      <label>V7 销售日
        <select className="ml-2 rounded-md border border-slate-700 bg-slate-950 p-2" value={selected} onChange={e=>setDay(e.target.value)}>
          {days.map(d=><option key={d}>{d}</option>)}
        </select>
      </label>
      <button type="button" disabled={!count} onClick={()=>{onImport(rows);setOpen(false);}}
        className="cursor-pointer rounded-md bg-teal-400 px-3 py-2 font-bold text-slate-950 hover:bg-teal-300 disabled:opacity-40">
        载入 {count} 场到分析队列
      </button>
      <span className="text-slate-400">只读原始盘赔{count<rows.length && ' · 跳过 '+(rows.length-count)+' 场无效报价'}</span>
    </>)}
    <button type="button" onClick={()=>{setOpen(false);}} className="cursor-pointer text-slate-400 hover:text-white">收起</button>
  </div>;
}
