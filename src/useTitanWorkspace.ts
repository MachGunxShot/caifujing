import { useEffect, useRef, useState } from 'react';
import type { Entry } from './utils/coreRulesV7';
import type { readTitanImport, Snapshot } from './utils/titanSnapshot';
import { v7Archive } from './utils/v7Archive';
import { mergeBatch } from './utils/v7Ledger';

export type TitanImport = ReturnType<typeof readTitanImport>;
const DAY_KEY = 'fortune_selected_sales_day';
const CHANGE_KEY = 'fortune_v7_updated';

export function useTitanWorkspace() {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [day, setDay] = useState(() => {
    try { return localStorage.getItem(DAY_KEY) || ''; } catch { return ''; }
  });
  const [pending, setPending] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [lastImport, setLastImport] = useState<{ previews:Snapshot[]; changes:Entry[]; message:string }>();
  const importing = useRef(false);
  const revision = useRef(0);

  useEffect(() => {
    try { if (day) localStorage.setItem(DAY_KEY,day); } catch { /* Session state still works. */ }
  },[day]);

  useEffect(() => {
    function refresh(event?: StorageEvent) {
      if (event && event.key !== CHANGE_KEY) return;
      const request = ++revision.current;
      v7Archive().then(rows => {
        if (request !== revision.current) return;
        setEntries(rows);
        setLoaded(true);
        setError('');
      }).catch(() => {
        if (request === revision.current) setError('V7 档案读取失败，请检查浏览器的本地存储权限。');
      });
    }
    refresh();
    window.addEventListener('storage',refresh);
    return () => {
      revision.current++;
      window.removeEventListener('storage',refresh);
    };
  },[]);

  function displayArchive(rows:Entry[]) {
    revision.current++;
    setEntries(rows);
    setLoaded(true);
    setError('');
    try { localStorage.setItem(CHANGE_KEY,String(Date.now())); } catch { /* Other tabs can refresh. */ }
  }

  async function saveImport({snapshots,previews}:TitanImport) {
    if (importing.current) throw Error('正在保存上一批，请稍后重试。');
    let imported: Entry[] = [];
    if (snapshots.length) {
      importing.current = true;
      setPending(true);
      try {
        const rows = await v7Archive(previous => {
          imported = mergeBatch(previous,snapshots);
          return imported;
        });
        displayArchive(rows);
        setDay(snapshots.map(s=>s.day).sort().at(-1)!);
      } finally {
        importing.current = false;
        setPending(false);
      }
    }
    const locked = imported.filter(e=>e.decision.section < 4).length;
    const early = imported.filter(e=>e.decision.section === 4).length;
    const notes = [...new Set(imported.map(e=>e.note).filter(n=>/重复|旧时点|保留|隔离/.test(n)))];
    const changes = imported.filter((e,i)=>e.changed && snapshots[i].at===e.snapshot.at);
    const message = ['V7 定盘 '+locked+' 场，早盘 '+early+' 场，剥离 '+(imported.length-locked-early)+' 场',
      ...(previews.length ? ['仅预览 '+previews.length+' 场'] : []), ...notes].join(' · ');
    setLastImport({previews,changes,message});
    return message;
  }

  return { entries, day, setDay, pending, loaded, error, lastImport, saveImport, displayArchive };
}

export type TitanWorkspace = ReturnType<typeof useTitanWorkspace>;
