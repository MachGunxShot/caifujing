import type { BatchMatchItem } from '../types/fortuneActuary';
import { encodeArchiveJson } from './archiveCodec';

export const QUEUE_STORAGE_KEY = 'fortune_actuary_batch_queue_v2';

// DOMException is not always an Error subclass, so check its name/code directly.
export function isQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, code } = error as { name?: unknown; code?: unknown };
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || code === 22;
}

// Keep the exact value this tab loaded. A newer queue must survive an older
// tab closing, running batch analysis, or finishing a delayed save.
export function createQueueWriter(initial: BatchMatchItem[], initialRaw: string | null | undefined) {
  let savedQueue = initial;
  let baseline = initialRaw;
  return {
    isDirty(queue: BatchMatchItem[]) { return queue !== savedQueue; },
    save(storage: Pick<Storage, 'getItem' | 'setItem'>, queue: BatchMatchItem[]) {
      if (queue === savedQueue) return null;
      if (baseline === undefined || storage.getItem(QUEUE_STORAGE_KEY) !== baseline) {
        throw new Error('此页无法确认队列仍是最新版本。请先导出本页备份，再刷新以载入已保存的队列。');
      }
      const json = JSON.stringify(queue);
      const stored = json.length > 250_000 ? encodeArchiveJson(json) : json;
      storage.setItem(QUEUE_STORAGE_KEY, stored);
      baseline = stored;
      savedQueue = queue;
      return stored;
    },
  };
}
