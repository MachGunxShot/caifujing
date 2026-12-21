import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { FullMatchData, PostMatchReview } from '../src/types/fortuneActuary';
import { generateActuarialRuleReport } from '../src/utils/actuaryEngine';
import {
  autoExtractDailyParlayReviews,
  buildPostMatchReview,
  evaluateMatchOutcomeAndExtractLesson,
  getParlayReviews,
  getPostMatchReviews,
  saveParlayReviews,
  savePostMatchReview,
  savePostMatchReviews,
} from '../src/utils/experienceStore';
import { PRESET_CASES } from '../src/utils/presetCases';
import {
  COMPRESSED_ARCHIVE_PREFIX,
  decodeArchiveJson,
  encodeArchiveJson,
  isCompressedArchive,
} from '../src/utils/archiveCodec';

const REVIEWS_KEY = 'fortune_actuary_reviews_v1';
const BACKUP_KEY = 'fortune_reviews_sales_day_backup_v1';
const QUEUE_KEY = 'fortune_actuary_batch_queue_v2';
const QUOTA = 700_000;
const archive = new Map<string, string>();
const PARLAYS_KEY = 'fortune_actuary_parlay_reviews_v1';
const writes = new Map<string, number>();

function storedLength(exceptKey?: string): number {
  let total = 0;
  for (const [key, value] of archive) {
    if (key !== exceptKey) total += value.length;
  }
  return total;
}

const quotaStorage: Storage = {
  get length() { return archive.size; },
  clear: () => archive.clear(),
  getItem: (key: string) => archive.get(key) ?? null,
  key: (index: number) => [...archive.keys()][index] ?? null,
  removeItem: (key: string) => { archive.delete(key); },
  setItem: (key: string, value: string) => {
    const next = String(value);
    if (storedLength(key) + next.length > QUOTA) {
      throw new DOMException('Setting the value exceeded the quota', 'QuotaExceededError');
    }
    archive.set(key, next);
    writes.set(key, (writes.get(key) || 0) + 1);
  },
};
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: quotaStorage });
Object.defineProperty(globalThis, 'window', { configurable: true, value: globalThis });

beforeEach(() => {
  archive.clear();
  writes.clear();
});

function fixture(day: string, home: string, away: string, score: number) {
  const data = structuredClone(PRESET_CASES[0].data);
  data.matchInfo = { ...data.matchInfo, homeTeam: home, awayTeam: away, matchTime: day + ' 20:00' };
  const report = generateActuarialRuleReport(data);
  report.decision.coreEligible = true;
  return buildPostMatchReview(data, report, score, 0);
}

test('batch reviews and daily parlays write once and keep rematches on their own sales days', () => {
  const rows = ['2026-10-11', '2026-10-12'].flatMap(day => [
    fixture(day, '北京', '上海', 2), fixture(day, '广州', '深圳', 1),
  ]);
  assert.equal(archive.size, 0);
  assert.equal(savePostMatchReviews([...rows, fixture('2026-10-12', '北京', '上海', 3)]), true);
  assert.equal(writes.get(REVIEWS_KEY), 1);
  const reviews = getPostMatchReviews();
  assert.equal(reviews.length, 4);
  assert.equal(new Set(reviews.map(r => r.id)).size, 4);
  const extracted = autoExtractDailyParlayReviews(reviews);
  const saved = saveParlayReviews(extracted, reviews);
  assert.equal(writes.get(PARLAYS_KEY), 1);
  assert.deepEqual(saved.map(p => p.salesDate), ['2026-10-12', '2026-10-11']);
  const beijingScores = () => getParlayReviews().map(p =>
    [p.match1, p.match2].find(leg => leg.homeTeam === '北京')?.actualScore);
  assert.deepEqual(beijingScores(), ['3-0', '2-0']);
  assert.equal(savePostMatchReview(fixture('2026-10-11', '北京', '上海', 4)), true);
  assert.deepEqual(beijingScores(), ['3-0', '4-0']);
  saveParlayReviews([extracted[0]], getPostMatchReviews());
  assert.deepEqual(beijingScores(), ['3-0', '4-0']);
  assert.equal(writes.get(PARLAYS_KEY), 2);
});

test('a failed extraction leaves the entire previous parlay archive intact', () => {
  const rows = [fixture('2026-10-12', '北京', '上海', 2), fixture('2026-10-12', '广州', '深圳', 1)];
  const extracted = autoExtractDailyParlayReviews(rows);
  quotaStorage.setItem(PARLAYS_KEY, '{broken');
  assert.throws(() => saveParlayReviews(extracted, rows));
  assert.equal(archive.get(PARLAYS_KEY), '{broken');
  quotaStorage.setItem(PARLAYS_KEY, '[]');
  quotaStorage.setItem('other-data', 'x'.repeat(QUOTA - 4));
  assert.throws(() => saveParlayReviews(extracted, rows), { name: 'QuotaExceededError' });
  assert.equal(archive.get(PARLAYS_KEY), '[]');
});

function baseReview(): PostMatchReview {
  const data: FullMatchData = structuredClone(PRESET_CASES[0].data);
  data.matchInfo = {
    ...data.matchInfo,
    homeTeam: '档案主队',
    awayTeam: '档案客队',
    matchTime: '2026-10-12 20:00',
  };
  return evaluateMatchOutcomeAndExtractLesson(
    data,
    generateActuarialRuleReport(data),
    2,
    0,
    '',
    false,
    undefined,
    Date.parse('2026-10-12T08:00:00Z'),
  );
}

test('compressed archive codec round-trips unicode JSON and shrinks it substantially', () => {
  const rows = Array.from({ length: 300 }, (_, index) => ({
    id: `r-${index}`,
    text: '财富经复盘档案：欧亚盘口联动与晚盘变轨证伪。'.repeat(12),
    score: index,
  }));
  const json = JSON.stringify(rows);
  const encoded = encodeArchiveJson(json);
  assert.ok(encoded.startsWith(COMPRESSED_ARCHIVE_PREFIX));
  assert.ok(isCompressedArchive(encoded));
  assert.ok(encoded.length < json.length / 3, `expected a large saving, got ${encoded.length} vs ${json.length}`);
  assert.equal(decodeArchiveJson(encoded), json);
  assert.equal(decodeArchiveJson(json), json);
});

test('legacy plain-JSON reviews are read, compressed, backed up and stay readable', () => {
  const review = baseReview();
  review.dissectionText = '长期复盘沉淀记录。'.repeat(800);
  const original = JSON.stringify([review]);
  quotaStorage.setItem(REVIEWS_KEY, original);

  const migrated = getPostMatchReviews();
  assert.equal(migrated.length, 1);
  assert.equal(migrated[0].id, review.id);
  const stored = quotaStorage.getItem(REVIEWS_KEY)!;
  assert.ok(isCompressedArchive(stored));
  assert.ok(stored.length < original.length / 2);
  assert.deepEqual(JSON.parse(decodeArchiveJson(stored)), migrated);
  assert.equal(decodeArchiveJson(quotaStorage.getItem(BACKUP_KEY)!), original);

  assert.deepEqual(getPostMatchReviews(), migrated);
  assert.equal(quotaStorage.getItem(REVIEWS_KEY), stored, 'an already compact archive is not rewritten');
});

test('compressing the legacy review archive frees the quota a queue save needs', () => {
  const base = baseReview();
  const legacyRows = Array.from({ length: 150 }, (_, index) => {
    const row = structuredClone(base);
    row.id = `quota-${index}`;
    row.matchData.matchInfo.homeTeam = `主队${index}`;
    row.matchData.matchInfo.awayTeam = `客队${index}`;
    return row;
  });
  const legacyRaw = JSON.stringify(legacyRows);
  assert.ok(legacyRaw.length > 350_000, `fixture should be large enough to fill the quota, got ${legacyRaw.length}`);
  quotaStorage.setItem(REVIEWS_KEY, legacyRaw);
  // Leave only a little room, as in the real browser where reviews filled localStorage.
  quotaStorage.setItem('other-data', 'x'.repeat(Math.max(0, QUOTA - legacyRaw.length - 20_000)));

  const queueJson = JSON.stringify([{ payload: '场'.repeat(60_000) }]);
  assert.throws(
    () => quotaStorage.setItem(QUEUE_KEY, queueJson),
    (error: unknown) => (error as { name?: string })?.name === 'QuotaExceededError',
  );

  const reviews = getPostMatchReviews();
  assert.equal(reviews.length, 150);
  assert.ok(isCompressedArchive(quotaStorage.getItem(REVIEWS_KEY)!));
  quotaStorage.setItem(QUEUE_KEY, queueJson);
  assert.equal(quotaStorage.getItem(QUEUE_KEY), queueJson);
});

test('saving a review to a nearly full legacy archive compresses before writing the backup', () => {
  const base = baseReview();
  const legacyRows = Array.from({ length: 120 }, (_, index) => {
    const row = structuredClone(base);
    row.id = `save-${index}`;
    row.matchData.matchInfo.homeTeam = `保存主队${index}`;
    row.matchData.matchInfo.awayTeam = `保存客队${index}`;
    return row;
  });
  const legacyRaw = JSON.stringify(legacyRows);
  quotaStorage.setItem(REVIEWS_KEY, legacyRaw);
  quotaStorage.setItem('other-data', 'x'.repeat(QUOTA - legacyRaw.length - 15_000));

  // evaluateMatchOutcomeAndExtractLesson persists its own result, so clone the
  // already-evaluated review instead of generating another one after seeding.
  const next = structuredClone(base);
  next.id = 'new-review';
  next.matchData.matchInfo.homeTeam = '新增主队';
  next.matchData.matchInfo.awayTeam = '新增客队';
  assert.equal(savePostMatchReview(next), true);
  assert.equal(getPostMatchReviews().length, 121);
  assert.ok(isCompressedArchive(quotaStorage.getItem(REVIEWS_KEY)!));
  assert.ok(isCompressedArchive(quotaStorage.getItem(BACKUP_KEY)!));
  assert.equal(decodeArchiveJson(quotaStorage.getItem(BACKUP_KEY)!), legacyRaw);
});
