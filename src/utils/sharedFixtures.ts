import type { BatchMatchItem, FullMatchData } from '../types/fortuneActuary';
import type { Entry } from './coreRulesV7';
import type { ParsedScoreItem } from './textParser';

export function selectedFixture(queue: BatchMatchItem[], current?: FullMatchData) {
  if (!current) return;
  const exact = queue.find(item => item.data === current);
  if (exact) return exact;
  const { homeTeam, awayTeam, matchTime } = current.matchInfo;
  const matches = queue.filter(({ data: { matchInfo } }) =>
    matchInfo.homeTeam === homeTeam && matchInfo.awayTeam === awayTeam && matchInfo.matchTime === matchTime
  );
  return matches.length === 1 ? matches[0] : undefined;
}

// A score suggestion is never a settlement. Require a stable ID and the same fixture
// in both archives, then let each desk run its own preview and confirmation.
export function sharedScores(entries: Entry[], queue: BatchMatchItem[], day: string, now = Date.now()) {
  const byId = new Map(queue.map(item => [item.id, item]));
  const review: ParsedScoreItem[] = [];
  const v7: string[] = [];
  for (const entry of entries) {
    const { snapshot, score } = entry;
    if (snapshot.day !== day || entry.decision.section >= 4) continue;
    const item = byId.get('titan-' + snapshot.id);
    if (!item) continue;
    const info = item.data.matchInfo;
    const kickoff = new Date(snapshot.kickoff + 8 * 3600000).toISOString().slice(0,16).replace('T',' ');
    if (snapshot.home !== info.homeTeam || snapshot.away !== info.awayTeam || kickoff !== info.matchTime) continue;
    const result = item.review?.actualScore || item.finalScore;
    const pair = result?.match(/^(\d{1,2})\s*[-:：]\s*(\d{1,2})$/);
    if (score && !result && !item.isReviewed) {
      review.push({
        id:'v7-'+snapshot.id+'-'+score.join('-'), matchedId:item.id, matchedName:'V7 · T'+snapshot.id, confidence:'HIGH',
        homeTeam:snapshot.home, awayTeam:snapshot.away, matchTime:kickoff,
        homeScore:score[0], awayScore:score[1],
      });
    } else if (!score && pair && item.isReviewed && item.review && now >= snapshot.kickoff + 90*60000) {
      const reviewed = item.review.matchData?.matchInfo;
      if (reviewed?.homeTeam !== snapshot.home || reviewed.awayTeam !== snapshot.away || reviewed.matchTime !== kickoff) continue;
      v7.push('T'+snapshot.id+' '+pair[1]+':'+pair[2]);
    }
  }
  return { review, v7:v7.join('\n') };
}
