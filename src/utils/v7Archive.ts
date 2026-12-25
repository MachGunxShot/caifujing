import type { Entry } from './coreRulesV7';

// Only persist changed matches. Serialize the read, decision and write in one transaction.
export function v7Archive(edit?: (rows: Entry[]) => Entry[]): Promise<Entry[]> {
  return new Promise((resolve,reject) => {
    const request = indexedDB.open('fortune-v7',1);
    request.onupgradeneeded = () => request.result.createObjectStore('fixtures',{ keyPath:'snapshot.id' });
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('fixtures',edit ? 'readwrite' : 'readonly');
      const store = tx.objectStore('fixtures');
      const read = store.getAll();
      let rows: Entry[] = [];
      tx.onabort = () => reject(tx.error || Error('档案写入中断'));
      tx.oncomplete = () => resolve(rows);
      read.onsuccess = () => {
        try {
          rows = read.result;
          if (!edit) return;
          const changes = edit(rows);
          const merged = new Map(rows.map(row => [row.snapshot.id,row]));
          for (const entry of changes) {
            store.put(entry);
            merged.set(entry.snapshot.id,entry);
          }
          rows = [...merged.values()];
        } catch (error) {
          tx.abort();
          reject(error);
        }
      };
      db.close();
    };
  });
}
