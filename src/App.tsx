/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useLayoutEffect, useRef, Suspense, lazy } from 'react';
import { Header } from './components/Header';
import { MatchInputForm } from './components/MatchInputForm';
import { ActuarialReport } from './components/ActuarialReport';
import { DataCalculations } from './components/DataCalculations';
import { AttachmentUploadModal } from './components/AttachmentUploadModal';
import { FullMatchData, AnalysisReportResult, BatchMatchItem } from './types/fortuneActuary';
import { PRESET_CASES, PresetCase } from './utils/presetCases';
import { generateActuarialRuleReport, compareEarlyVsLateConfidence } from './utils/actuaryEngine';
import {
  calculateSalesDate,
  calibrateReviewSalesDate,
  hasExplicitKickoffDate,
  parseKickoffDetails,
  isMatchBeforeOrAtCutoff,
  matchTeamsFuzzy,
  normalizeTeamName,
  extractKickoffTime,
} from './utils/salesDayUtils';
import {
  indexReviewDays,
  getActiveExperiencePromptText,
  buildPostMatchReview,
  savePostMatchReview,
  getPostMatchReviews,
} from './utils/experienceStore';
import { AlertTriangle, ChevronDown, RotateCcw } from 'lucide-react';

// The full-width tabs are by far the largest components; load them on first visit
// so the default report tab doesn't pay for them up front.
const BatchMatrixDashboard = lazy(() => import('./components/BatchMatrixDashboard').then((m) => ({ default: m.BatchMatrixDashboard })));
const ReviewEvolutionView = lazy(() => import('./components/ReviewEvolutionView').then((m) => ({ default: m.ReviewEvolutionView })));
const V7Desk = lazy(() => import('./components/V7Desk'));
const ModelKnowledgeBase = lazy(() => import('./components/ModelKnowledgeBase').then((m) => ({ default: m.ModelKnowledgeBase })));

import { createQueueWriter, isQuotaExceededError, QUEUE_STORAGE_KEY } from './utils/queuePersistence';
import { hasVerifiedSnapshot, sealQueuePrediction, snapshotKickoff } from './utils/predictionSnapshot';
import { WorkbenchArchive } from './components/WorkbenchArchive';
import { importWorkbench } from './utils/titanWorkbench';
import type { Snapshot } from './utils/titanSnapshot';
import { selectedFixture } from './utils/sharedFixtures';
import { decodeArchiveJson } from './utils/archiveCodec';
import { useTitanWorkspace, type TitanImport } from './useTitanWorkspace';
const WORKSPACE_BACKUP_KEY = 'fortune_actuary_user_workspace';
const MATCH_STORAGE_KEY = 'fortune_actuary_current_match_v2';
const REPORT_STORAGE_KEY = 'fortune_actuary_current_report_v2';
const ACTIVE_TAB_STORAGE_KEY = 'fortune_actuary_active_tab_v2';

// The active queue key is authoritative; the workspace backup is written less often
// and is only a recovery source when the active key is missing or unreadable.
const BACKUP_INTERVAL_MS = 5 * 60 * 1000;

const LEGACY_STORAGE_KEYS = [
  'fortune_actuary_batch_queue_v2',
  'fortune_actuary_user_workspace',
  'fortune_actuary_batch_queue',
  'fortune_actuary_batch_queue_v1',
  'fortune_actuary_queue',
  'fortune_actuary_matches',
];

import { extractLeagueFromText } from './utils/textParser';

/**
 * Sanitizes and recalibrates queue items against current actuarial rules,
 * clearing false shifts from first-time single uploads and fixing inverted confidence states.
 */
function sanitizeAndRecalibrateQueue(queue: BatchMatchItem[]): BatchMatchItem[] {
  return queue.map((item) => {
    if ((item.isLocked || item.isReviewed || item.marketRecordedAt !== undefined || item.predictionSnapshot) && item.report) return item;
    // If kickoff time was lost or left as '临场', see if marketStory has the time
    let matchTime = item.data.matchInfo.matchTime;
    if (!matchTime || matchTime === '临场') {
      const storyTime = extractKickoffTime(item.data.matchInfo.marketStory || '');
      if (storyTime && storyTime !== '临场') {
        matchTime = storyTime;
      }
    }

    // Recalibrate league if it was left unstated or defaulted to generic fallback ('常规联赛' / '常规赛事')
    let league = item.data.matchInfo.league;
    if (!league || league === '常规联赛' || league === '常规赛事') {
      const calibratedLeague =
        extractLeagueFromText(`${item.data.matchInfo.homeTeam} vs ${item.data.matchInfo.awayTeam}`) ||
        extractLeagueFromText(item.data.matchInfo.marketStory || '');
      if (calibratedLeague) {
        league = calibratedLeague;
      }
    }

    const currentData: FullMatchData = {
      ...item.data,
      matchInfo: {
        ...item.data.matchInfo,
        matchTime,
        league: league || item.data.matchInfo.league || '常规联赛',
      },
    };

    const rep = generateActuarialRuleReport(currentData);

    // Check if match has genuine dual-odds evidence (either intra-text early vs late, or genuine update from early snapshot)
    const hasDualOdds = Boolean(
      (currentData.asianHandicap?.earlyHandicap &&
       currentData.asianHandicap?.lateHandicap &&
       currentData.asianHandicap.earlyHandicap !== currentData.asianHandicap.lateHandicap) ||
      Math.abs((currentData.asianHandicap?.earlyHomeOdds || 0) - (currentData.asianHandicap?.lateHomeOdds || 0)) > 0.02 ||
      Math.abs((currentData.euroOdds?.earlyWin || 0) - (currentData.euroOdds?.lateWin || 0)) > 0.02 ||
      (item.earlyDataSnapshot && (
        (item.earlyDataSnapshot.asianHandicap?.lateHandicap &&
         currentData.asianHandicap?.lateHandicap &&
         item.earlyDataSnapshot.asianHandicap.lateHandicap !== currentData.asianHandicap.lateHandicap) ||
        Math.abs((item.earlyDataSnapshot.asianHandicap?.lateHomeOdds || 0) - (currentData.asianHandicap?.lateHomeOdds || 0)) > 0.02 ||
        Math.abs((item.earlyDataSnapshot.euroOdds?.lateWin || 0) - (currentData.euroOdds?.lateWin || 0)) > 0.02
      ))
    );

    let confidenceShift = hasDualOdds
      ? compareEarlyVsLateConfidence(
          currentData,
          item.earlyReportSnapshot,
          rep,
          item.earlyDataSnapshot
        )
      : undefined;

    // Strict mathematical sanity check: star jumps MUST increase confidence; star drops MUST decrease
    if (confidenceShift) {
      if (confidenceShift.starChange > 0 && confidenceShift.shiftType !== 'INCREASED') {
        confidenceShift = { ...confidenceShift, shiftType: 'INCREASED' };
      } else if (confidenceShift.starChange < 0 && confidenceShift.shiftType !== 'DECREASED') {
        confidenceShift = { ...confidenceShift, shiftType: 'DECREASED' };
      }
    }

    return {
      ...item,
      data: currentData,
      report: rep,
      confidenceShift,
    };
  });
}

/**
 * Cross-references matches in the queue against the persistent PostMatchReview store,
 * guaranteeing that any match ever reviewed retains its finalScore, isReviewed flag,
 * and review object even after page reloads or cache re-evaluations.
 */
function syncQueueWithSavedReviews(queue: BatchMatchItem[]): BatchMatchItem[] {
  try {
    const sanitizedQueue = sanitizeAndRecalibrateQueue(queue);
    const reviews = getPostMatchReviews();
    if (!reviews || reviews.length === 0) return sanitizedQueue;

    const byId = new Map(reviews.map(review => [review.id,review]));
    const byDay = indexReviewDays(reviews);
    return sanitizedQueue.map((item) => {
      // Refresh embedded copies from the authoritative archive after sales-day corrections.
      if (item.isReviewed && item.finalScore && item.review) {
        const savedReview = byId.get(item.review.id);
        return savedReview ? { ...item, review: savedReview, finalScore:savedReview.actualScore } : item;
      }

      const home = (item.data?.matchInfo?.homeTeam || '').trim();
      const away = (item.data?.matchInfo?.awayTeam || '').trim();

      const linked = byId.get(item.review?.id || item.id);
      const time = item.data.matchInfo.matchTime;
      const candidates = hasExplicitKickoffDate(time)
        ? byDay.get(calculateSalesDate(time,item.timestamp).salesDate) || []
        : reviews;
      const kickoff = snapshotKickoff(item.data);
      const matches = linked ? [] : candidates.filter(r =>
        matchTeamsFuzzy(home,r.matchData.matchInfo.homeTeam) &&
        matchTeamsFuzzy(away,r.matchData.matchInfo.awayTeam) &&
        (kickoff === undefined || snapshotKickoff(r.matchData) === kickoff)
      );
      const matchedReview = linked || (matches.length === 1 ? matches[0] : undefined);
      if (matchedReview) {
        return {
          ...item,
          isReviewed: true,
          finalScore: matchedReview.actualScore,
          isLocked: true,
          review: matchedReview,
        };
      }

      return item;
    });
  } catch (e) {
    console.warn('syncQueueWithSavedReviews error:', e);
    return sanitizeAndRecalibrateQueue(queue);
  }
}

/**
 * Robust loader that searches all historical storage keys to recover user's real analyzed matches,
 * while preventing teaching presets from polluting the user's authentic workspace.
 */
function loadUserSavedQueue(activeRaw: string | null | undefined): BatchMatchItem[] {
  for (const key of LEGACY_STORAGE_KEYS) {
    try {
      const saved = key === QUEUE_STORAGE_KEY ? activeRaw : localStorage.getItem(key);
      if (saved) {
        const parsed = JSON.parse(decodeArchiveJson(saved));
        // An intentionally emptied active queue must stay empty, not be refilled from older keys.
        if (key === QUEUE_STORAGE_KEY && Array.isArray(parsed) && parsed.length === 0) return [];
        if (Array.isArray(parsed) && parsed.length > 0) {
          // Filter to user's real analyzed matches (exclude preset cases)
          const realMatches = parsed.filter(
            (item: any) =>
              item &&
              item.data &&
              item.data.matchInfo &&
              item.data.matchInfo.homeTeam &&
              !item.id?.startsWith('preset-') &&
              !PRESET_CASES.some((c) => c.id === item.id)
          );
          if (realMatches.length > 0) {
            return syncQueueWithSavedReviews(realMatches);
          }
        }
      }
    } catch (e) {
      console.warn(`Failed reading saved queue from ${key}:`, e);
    }
  }

  // Check if there is a single analyzed match saved from yesterday
  try {
    const singleMatch =
      localStorage.getItem(MATCH_STORAGE_KEY) ||
      localStorage.getItem('fortune_actuary_current_match');
    if (singleMatch) {
      const parsed = JSON.parse(singleMatch);
      if (
        parsed &&
        parsed.matchInfo &&
        parsed.matchInfo.homeTeam &&
        !PRESET_CASES.some(
          (c) =>
            c.data.matchInfo.homeTeam === parsed.matchInfo.homeTeam &&
            c.data.matchInfo.awayTeam === parsed.matchInfo.awayTeam
        )
      ) {
        return syncQueueWithSavedReviews([
          {
            id: `restored-${Date.now()}`,
            sourceName: `历史实战_${parsed.matchInfo.homeTeam}vs${parsed.matchInfo.awayTeam}`,
            data: parsed,
            report: generateActuarialRuleReport(parsed),
            status: 'done',
            timestamp: Date.now(),
          },
        ]);
      }
    }
  } catch (e) {}

  // If no user matches exist at all (clean pristine state), return empty array.
  // Never silently inject teaching presets into the user's real workspace!
  return [];
}

export default function App() {
  const initialPreset = PRESET_CASES[1]; // 【高息吸筹 / 名气诱导】

  // Persistent Batch Queue: load user's real analyzed matches from localStorage!
  const [initialWorkspace] = useState(() => {
    let raw: string | null | undefined;
    try { raw = localStorage.getItem(QUEUE_STORAGE_KEY); } catch { /* Storage is unavailable. */ }
    const queue = loadUserSavedQueue(raw);
    return { queue, writer: createQueueWriter(queue, raw), restoreDay:raw===null && !queue.length };
  });
  const [batchQueue, setBatchQueue] = useState(initialWorkspace.queue);
  const [storageWarning, setStorageWarning] = useState<string | null>(null);
  const lastBackupAtRef = useRef(0);

  // Persistent Match Data
  const [matchData, setMatchData] = useState<FullMatchData>(() => {
    try {
      const saved =
        localStorage.getItem(MATCH_STORAGE_KEY) ||
        localStorage.getItem('fortune_actuary_current_match');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && parsed.matchInfo && parsed.matchInfo.homeTeam) {
          return parsed;
        }
      }
      // If no single match, reuse the queue already loaded above (loading again re-runs migrations)
      if (batchQueue.length > 0 && batchQueue[0].data?.matchInfo?.homeTeam) {
        return batchQueue[0].data;
      }
    } catch (e) {}
    return initialPreset.data;
  });

  // Persistent Active Tab
  const workspace = useTitanWorkspace();
  const { day:v7Day, setDay:setV7Day } = workspace;
  const [activeTab, setActiveTab] = useState<'report' | 'calculator' | 'models' | 'batch' | 'review' | 'v7'>(() => {
    try {
      const saved = localStorage.getItem(ACTIVE_TAB_STORAGE_KEY);
      if (saved && ['report', 'calculator', 'models', 'batch', 'review', 'v7'].includes(saved)) {
        return saved as any;
      }
    } catch (e) {}
    return 'v7';
  });

  const [isLoading, setIsLoading] = useState<boolean>(false);
  const analyzeAbortRef = useRef<AbortController | null>(null);
  const analyzingDataRef = useRef<FullMatchData | null>(null);
  const [rawAiText, setRawAiText] = useState<string>('');

  // Persistent Report
  const [report, setReport] = useState<AnalysisReportResult>(() => {
    try {
      const saved = localStorage.getItem(REPORT_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && parsed.identifiedModel) {
          return parsed;
        }
      }
    } catch (e) {}
    return generateActuarialRuleReport(matchData || initialPreset.data);
  });

  // Attachment upload modal state
  const [isUploadModalOpen, setIsUploadModalOpen] = useState(false);
  const [isBatchAnalyzing, setIsBatchAnalyzing] = useState(false);
  const [showResetPresetsConfirm, setShowResetPresetsConfirm] = useState(false);
  const [appNotice, setAppNotice] = useState<string | null>(null);
  
  // Notification banner for multi-import differential updates & lock protection
  const [importNotification, setImportNotification] = useState<{
    message: string;
    details: string;
    protectedCount: number;
    updatedCount: number;
    newCount: number;
  } | null>(null);

  // Independent mode states: 'single' (2-column matched workbench) vs 'batch' (independent full-width page)
  const [reportMode, setReportMode] = useState<'single' | 'batch'>('single');
  const [calcMode, setCalcMode] = useState<'single' | 'batch'>('single');

  const latestQueueRef = useRef(batchQueue);
  const persistQueueRef = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    latestQueueRef.current = batchQueue;
    const { writer } = initialWorkspace;
    const persist = () => {
      const json = writer.save(localStorage, latestQueueRef.current);
      if (json === null) return;
      setStorageWarning(null);
      if (Date.now() - lastBackupAtRef.current >= BACKUP_INTERVAL_MS) {
        try {
          localStorage.setItem(WORKSPACE_BACKUP_KEY, json);
          lastBackupAtRef.current = Date.now();
        } catch {
          localStorage.removeItem(WORKSPACE_BACKUP_KEY);
        }
      }
    };
    persistQueueRef.current = persist;
    const writeQueue = async () => {
      // Serialize the version check and write across localhost tabs.
      if (navigator.locks) await navigator.locks.request(QUEUE_STORAGE_KEY, persist);
      else persist();
    };
    const flush = async () => {
      if (!writer.isDirty(latestQueueRef.current)) return;
      try {
        await writeQueue();
      } catch (error) {
        let failure = error;
        if (isQuotaExceededError(error)) {
          // The review archive used to fill localStorage with megabytes of plain
          // JSON. Reclaim duplicate backups and compact a legacy archive, then
          // retry the same write instead of losing the queue change.
          try { localStorage.removeItem(WORKSPACE_BACKUP_KEY); } catch { /* ignore */ }
          try { getPostMatchReviews(); } catch { /* ignore */ }
          try {
            await writeQueue();
            return;
          } catch (retryError) {
            failure = retryError;
          }
        }
        if (isQuotaExceededError(failure)) {
          setStorageWarning('队列未保存：浏览器本地存储空间已满。请先导出本页备份，清理浏览器存储空间后重试。');
        } else if (failure instanceof Error && failure.name === 'Error' && failure.message) {
          setStorageWarning(failure.message);
        } else {
          setStorageWarning('队列未保存，请导出本页备份并检查浏览器存储空间。');
        }
      }
    };
    void flush();
  }, [batchQueue, initialWorkspace]);

  // Mount-only pagehide listener: browsers drop async navigator.locks promises during unload,
  // so flush any pending dirty queue synchronously before the tab closes.
  useEffect(() => {
    const { writer } = initialWorkspace;
    const handlePageHide = () => {
      if (!writer.isDirty(latestQueueRef.current)) return;
      try {
        persistQueueRef.current();
      } catch {
        // Ignore unload-time storage errors
      }
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => window.removeEventListener('pagehide', handlePageHide);
  }, [initialWorkspace]);

  useEffect(() => {
    const warn = () => setStorageWarning('复盘档案写入失败。请保留当前页面并检查浏览器存储空间和档案格式。');
    window.addEventListener('fortune-review-save-error', warn);
    return () => window.removeEventListener('fortune-review-save-error', warn);
  }, []);

  // Switching to (or editing) another match makes a pending AI answer stale: cancel it.
  useEffect(() => {
    if (analyzeAbortRef.current && analyzingDataRef.current !== matchData) {
      analyzeAbortRef.current.abort();
      analyzeAbortRef.current = null;
      analyzingDataRef.current = null;
      setIsLoading(false);
    }
  }, [matchData]);

  // Auto-persist matchData
  useEffect(() => {
    try {
      localStorage.setItem(MATCH_STORAGE_KEY, JSON.stringify(matchData));
    } catch (e) {}
  }, [matchData]);

  // Auto-persist report
  useEffect(() => {
    try {
      localStorage.setItem(REPORT_STORAGE_KEY, JSON.stringify(report));
    } catch (e) {}
  }, [report]);

  // Auto-persist activeTab
  useEffect(() => {
    try {
      localStorage.setItem(ACTIVE_TAB_STORAGE_KEY, activeTab);
    } catch (e) {}
  }, [activeTab]);

  // Explicit handler to reload 5 classic teaching presets (confirmed via in-app modal)
  const handleResetToPresets = () => {
    setShowResetPresetsConfirm(true);
  };

  const confirmResetToPresets = () => {
    const presets: BatchMatchItem[] = PRESET_CASES.map((c) => ({
      id: c.id,
      sourceName: c.name,
      data: c.data,
      report: generateActuarialRuleReport(c.data),
      status: 'done' as const,
      timestamp: Date.now(),
    }));
    latestQueueRef.current = presets;
    setBatchQueue(presets);
    setMatchData(PRESET_CASES[1].data);
    setReport(generateActuarialRuleReport(PRESET_CASES[1].data));
    setShowResetPresetsConfirm(false);
  };

  // Analyze function calling server-side Gemini with actuarial rule engine fallback
  const handleAnalyze = async (dataToAnalyze: FullMatchData = matchData) => {
    // Only the latest request may write results: a slow answer for match A must not
    // overwrite the report of match B that the user switched to in the meantime.
    analyzeAbortRef.current?.abort();
    const controller = new AbortController();
    analyzeAbortRef.current = controller;
    analyzingDataRef.current = dataToAnalyze;

    setIsLoading(true);
    setRawAiText('');
    // Instant local actuarial rule engine computation for immediate responsiveness
    const localReport = generateActuarialRuleReport(dataToAnalyze);
    setReport(localReport);
    setActiveTab('report');

    try {
      if (localReport.decision.v4Assessment) return;
      const experiencePrompt = getActiveExperiencePromptText();
      const response = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...dataToAnalyze,
          experiencePrompt,
        }),
        signal: controller.signal,
      });

      if (response.ok) {
        const data = await response.json();
        if (controller.signal.aborted) return;
        // Engine fallback text is the same content as localReport; keep it labelled as engine output.
        if (data.aiAnalysis && data.source === 'GEMINI_AI') {
          setRawAiText(data.aiAnalysis);

          // If the AI response contains structured sections, we can enhance the report
          const aiText = data.aiAnalysis as string;
          let parsedImpression = localReport.firstImpression;
          let parsedLieDetection = localReport.threeDimLieDetection;
          let parsedVerdict = localReport.finalVerdict;

          // Extract section 1
          const s1Match = aiText.match(/(?:1\.\s*)?【盘面第一印象】[：:]?\s*([\s\S]*?)(?=(?:2\.\s*)?【三维联动测谎】|$)/);
          if (s1Match && s1Match[1].trim()) {
            parsedImpression = s1Match[1].trim();
          }

          // Extract section 2
          const s2Match = aiText.match(/(?:2\.\s*)?【三维联动测谎】[：:]?\s*([\s\S]*?)(?=(?:3\.\s*)?【财富经最终判定】|$)/);
          if (s2Match && s2Match[1].trim()) {
            parsedLieDetection = s2Match[1].trim();
          }

          // Extract section 3
          const s3Match = aiText.match(/(?:3\.\s*)?【财富经最终判定】[：:]?\s*([\s\S]*)/);
          if (s3Match && s3Match[1].trim()) {
            const s3Content = s3Match[1].trim();
            const recMatch = s3Content.match(/【?推荐方向[】:：]?\s*([^\n\r]+)/);
            const riskMatch = s3Content.match(/【?避坑风险提示[】:：]?\s*([\s\S]+)/);

            parsedVerdict = {
              direction: recMatch ? `【推荐方向】：${recMatch[1].trim()}` : localReport.finalVerdict.direction,
              directionDetail: s3Content.split('\n')[0] || localReport.finalVerdict.directionDetail,
              riskWarning: riskMatch ? riskMatch[1].trim() : localReport.finalVerdict.riskWarning,
            };
          }

          setReport({
            ...localReport,
            firstImpression: parsedImpression,
            threeDimLieDetection: parsedLieDetection,
            finalVerdict: parsedVerdict,
            source: 'GEMINI_AI',
            geminiModel: typeof data.geminiModel === 'string' ? data.geminiModel : undefined,
          });
        }
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      console.warn('Backend Gemini API call skipped or errored, using deterministic actuarial engine:', err);
    } finally {
      if (analyzeAbortRef.current === controller) {
        analyzeAbortRef.current = null;
        analyzingDataRef.current = null;
        setIsLoading(false);
      }
    }
  };

  const handleSelectPreset = (preset: PresetCase) => {
    setMatchData(preset.data);
    setRawAiText('');
    handleAnalyze(preset.data);
  };

  const handleReset = () => {
    const blank: FullMatchData = {
      matchInfo: {
        league: '',
        homeTeam: '',
        awayTeam: '',
        matchTime: '',
        marketStory: '',
      },
      asianHandicap: {
        earlyHandicap: '0',
        earlyHomeOdds: 1.90,
        earlyAwayOdds: 1.90,
        lateHandicap: '0',
        lateHomeOdds: 1.90,
        lateAwayOdds: 1.90,
      },
      euroOdds: {
        earlyWin: 2.50,
        earlyDraw: 3.20,
        earlyLoss: 2.60,
        lateWin: 2.50,
        lateDraw: 3.20,
        lateLoss: 2.60,
      },
      overUnder: {
        earlyLine: '2.5',
        earlyOverOdds: 1.90,
        earlyUnderOdds: 1.90,
        lateLine: '2.5',
        lateOverOdds: 1.90,
        lateUnderOdds: 1.90,
      },
      additionalNotes: '',
    };
    setMatchData(blank);
    setRawAiText('');
    setReport(generateActuarialRuleReport(blank));
  };

  // Image analysis callback
  const handleImageAnalyzed = (targetData: FullMatchData, aiAnalysis: string, geminiModel?: string) => {
    const updatedReport = generateActuarialRuleReport(targetData);
    setMatchData(targetData);
    const reportAiText = updatedReport.decision.v4Assessment ? '' : aiAnalysis;
    if (reportAiText) {
      updatedReport.source = 'GEMINI_AI';
      updatedReport.geminiModel = geminiModel;
    }
    setRawAiText(reportAiText);
    setReport(updatedReport);
    setActiveTab('report');
    setReportMode('single');
    setAppNotice('截图分析已加入共享队列。V7 定盘需要球探逐家快照。');

    // Add to batch queue
    const newItem: BatchMatchItem = {
      id: `img-${Date.now()}`,
      sourceName: `截图识盘_${targetData.matchInfo.homeTeam}vs${targetData.matchInfo.awayTeam}`,
      data: targetData,
      report: updatedReport,
      rawAiText: reportAiText,
      marketRecordedAt: Date.now(),
      status: 'done',
      timestamp: Date.now(),
    };
    setBatchQueue((prev) => [newItem, ...prev]);
  };

  // Explicit handler to purge teaching presets and keep only real analyzed matches
  const handlePurgePresets = () => {
    const prev = latestQueueRef.current;
    const filtered = prev.filter(
      (item) =>
        !item.id.startsWith('preset-') &&
        !PRESET_CASES.some((c) => c.id === item.id)
    );
    if (filtered.length === 0) {
      setAppNotice('当前队列仅包含教学预设案例，请先导入您的实战分析比赛。');
      return;
    }
    setAppNotice(null);
    latestQueueRef.current = filtered;
    setBatchQueue(filtered);
  };

  // Explicit handler to import an entire batch queue backup (JSON)
  const handleImportQueue = (imported: BatchMatchItem[]) => {
    if (!Array.isArray(imported) || imported.length === 0) return;
    const first = imported[0];
    const firstReport = first.report || generateActuarialRuleReport(first.data);
    setBatchQueue(imported);
    setMatchData(first.data);
    setReport(firstReport);
  };

  // Older installations may have only a V7 archive. Never refill an explicitly cleared queue.
  const restoreDay = useRef(initialWorkspace.restoreDay);
  useEffect(()=>{
    if (!restoreDay.current || !workspace.loaded) return;
    restoreDay.current = false;
    if (workspace.lastImport || workspace.pending || latestQueueRef.current.length) return;
    const days = new Set(workspace.entries.map(entry=>entry.snapshot.day));
    const day = days.has(v7Day) ? v7Day : [...days].sort().at(-1);
    if (!day) return;
    const rows = workspace.entries.filter(entry=>entry.snapshot.day===day).map(entry=>entry.snapshot);
    const result = syncWorkbench(rows);
    if (result.available) setAppNotice('已从 V7 恢复 '+day+' 的盘赔。'+result.message);
  },[workspace.loaded]);

  function syncWorkbench(snapshots:Snapshot[]) {
    const current = latestQueueRef.current;
    const queue = current.filter(item=>!item.id.startsWith('preset-') && !PRESET_CASES.some(c=>c.id===item.id));
    const {first,items,added,updated,kept,skipped} = importWorkbench(queue,snapshots);
    if (first) {
      if (items !== queue) {
        latestQueueRef.current = items;
        setBatchQueue(items);
      }
      setImportNotification(null);
      const chosen = selectedFixture(items,matchData);
      const keepSelection = chosen && snapshots.some(s=>'titan-'+s.id === chosen.id);
      const active = keepSelection ? chosen : first;
      setMatchData(active.data);
      setRawAiText('');
      setReport(active.report ?? generateActuarialRuleReport(active.data));
      setReportMode('single');
      setCalcMode('single');
    }
    const message = '分析队列新增 '+added+' 场，更新 '+updated+' 场，沿用 '+kept+' 场。'+
      (skipped.length?'跳过 '+skipped.length+' 场（'+skipped.slice(0,2).join(' · ')+'）。':'');
    return { available:!!first, message };
  }

  function loadWorkbench(snapshots:Snapshot[], destination:'batch'|'report' = activeTab==='report'?'report':'batch') {
    const result = syncWorkbench(snapshots);
    setAppNotice(result.message);
    if (result.available) {
      if (snapshots[0]?.day) setV7Day(snapshots[0].day);
      setActiveTab(destination);
    }
  }

  function selectArchiveDay(day:string) {
    setV7Day(day);
    const rows = workspace.entries.filter(entry=>entry.snapshot.day===day).map(entry=>entry.snapshot);
    setAppNotice(syncWorkbench(rows).message);
  }

  async function importTitan(batch:TitanImport) {
    const message = await workspace.saveImport(batch);
    const result = syncWorkbench([...batch.snapshots,...batch.previews]);
    setAppNotice(message+'。'+result.message);
    if (!result.available) setActiveTab('v7');
  }

  // Batch imported callback (Smart Merge with Lock Protection: never overwrites locked/started matches!)
  const handleBatchImported = (matches: FullMatchData[]) => {
    let protectedCount = 0;
    let updatedCount = 0;
    let newCount = 0;
    let incConfidenceCount = 0;
    let decConfidenceCount = 0;
    let stableConfidenceCount = 0;

    const prevQueue = latestQueueRef.current;
    // If queue is currently ONLY the default teaching presets, replace them with user's real imported matches!
    const isOnlyPresets = prevQueue.every(
      (item) =>
        item.id.startsWith('preset-') ||
        PRESET_CASES.some((c) => c.id === item.id)
    );
    const updatedQueue = isOnlyPresets ? [] : [...prevQueue];
    let firstIndex = -1;

    for (const m of matches) {
      const home = m.matchInfo.homeTeam.trim();
      const away = m.matchInfo.awayTeam.trim();
      const incomingKickoff = snapshotKickoff(m);
      const existingIndex = updatedQueue.findIndex(item => {
        const info = item.data.matchInfo;
        if (!matchTeamsFuzzy(info.homeTeam,home) || !matchTeamsFuzzy(info.awayTeam,away)) return false;
        const kickoff = snapshotKickoff(item.data);
        if (incomingKickoff !== undefined && kickoff !== undefined) return incomingKickoff === kickoff;
        return !hasExplicitKickoffDate(m.matchInfo.matchTime) || !hasExplicitKickoffDate(info.matchTime) ||
          calculateSalesDate(m.matchInfo.matchTime).salesDate === calculateSalesDate(info.matchTime,item.timestamp).salesDate;
      });

      if (firstIndex < 0) firstIndex = existingIndex >= 0 ? existingIndex : updatedQueue.length;
      if (existingIndex >= 0) {
        let existing = updatedQueue[existingIndex];
        const kickoff = snapshotKickoff(existing.data);
        if (kickoff !== undefined && kickoff <= Date.now()) {
          existing = { ...sealQueuePrediction(existing, Date.now()), isLocked: true };
          updatedQueue[existingIndex] = existing;
        }
        if (existing.isLocked || existing.predictionSnapshot || existing.isReviewed || existing.finalScore) {
          protectedCount++;
          // Lock Protection: preserve locked odds and predictions.
          // If matchTime was previously '临场' or missing, update matchTime from new data!
          if (!existing.predictionSnapshot && (!existing.data.matchInfo.matchTime || existing.data.matchInfo.matchTime === '临场') &&
              m.matchInfo.matchTime && m.matchInfo.matchTime !== '临场') {
            updatedQueue[existingIndex] = {
              ...existing,
              data: {
                ...existing.data,
                matchInfo: {
                  ...existing.data.matchInfo,
                  matchTime: m.matchInfo.matchTime,
                },
              },
            };
          }
          continue;
        }

        // Smart Early-vs-Late Merge: Even if the match was previously analyzed or reviewed in the morning,
        // late market data must update the actuarial report so the 2串1 parlay recommendation reflects late market shifts!
        updatedCount++;

        const prevData = existing.data;
        const prevReport = existing.report || generateActuarialRuleReport(prevData);
        const earlyDataToCompare = existing.earlyDataSnapshot || prevData;
        const earlyReportToCompare = existing.earlyReportSnapshot || prevReport;

        const mergedMatchData: FullMatchData = {
          ...m,
          matchInfo: {
            ...m.matchInfo,
            homeProfile: m.matchInfo.homeProfile ?? prevData.matchInfo.homeProfile,
            awayProfile: m.matchInfo.awayProfile ?? prevData.matchInfo.awayProfile,
            matchTime: (m.matchInfo.matchTime && !/临场|已完场/.test(m.matchInfo.matchTime))
              ? m.matchInfo.matchTime
              : (prevData.matchInfo.matchTime || m.matchInfo.matchTime || '临场'),
            marketStory: m.matchInfo.marketStory || prevData.matchInfo.marketStory,
          },
          euroOdds: {
            // If previous match data already captured earlyWin, and the new upload only has late odds
            earlyWin: (prevData.euroOdds.earlyWin > 0 && (!m.euroOdds.earlyWin || m.euroOdds.earlyWin === m.euroOdds.lateWin))
              ? prevData.euroOdds.earlyWin
              : (m.euroOdds.earlyWin || prevData.euroOdds.earlyWin),
            earlyDraw: (prevData.euroOdds.earlyDraw > 0 && (!m.euroOdds.earlyDraw || m.euroOdds.earlyDraw === m.euroOdds.lateDraw))
              ? prevData.euroOdds.earlyDraw
              : (m.euroOdds.earlyDraw || prevData.euroOdds.earlyDraw),
            earlyLoss: (prevData.euroOdds.earlyLoss > 0 && (!m.euroOdds.earlyLoss || m.euroOdds.earlyLoss === m.euroOdds.lateLoss))
              ? prevData.euroOdds.earlyLoss
              : (m.euroOdds.earlyLoss || prevData.euroOdds.earlyLoss),
            lateWin: m.euroOdds.lateWin || prevData.euroOdds.lateWin,
            lateDraw: m.euroOdds.lateDraw || prevData.euroOdds.lateDraw,
            lateLoss: m.euroOdds.lateLoss || prevData.euroOdds.lateLoss,
          },
          asianHandicap: {
            earlyHandicap: prevData.asianHandicap.earlyHandicap || m.asianHandicap.earlyHandicap,
            earlyHomeOdds: (prevData.asianHandicap.earlyHomeOdds > 0 && (!m.asianHandicap.earlyHomeOdds || m.asianHandicap.earlyHomeOdds === m.asianHandicap.lateHomeOdds))
              ? prevData.asianHandicap.earlyHomeOdds
              : (m.asianHandicap.earlyHomeOdds || prevData.asianHandicap.earlyHomeOdds),
            earlyAwayOdds: (prevData.asianHandicap.earlyAwayOdds > 0 && (!m.asianHandicap.earlyAwayOdds || m.asianHandicap.earlyAwayOdds === m.asianHandicap.lateAwayOdds))
              ? prevData.asianHandicap.earlyAwayOdds
              : (m.asianHandicap.earlyAwayOdds || prevData.asianHandicap.earlyAwayOdds),
            lateHandicap: m.asianHandicap.lateHandicap || prevData.asianHandicap.lateHandicap,
            lateHomeOdds: m.asianHandicap.lateHomeOdds || prevData.asianHandicap.lateHomeOdds,
            lateAwayOdds: m.asianHandicap.lateAwayOdds || prevData.asianHandicap.lateAwayOdds,
          },
          overUnder: {
            earlyLine: prevData.overUnder.earlyLine || m.overUnder.earlyLine,
            earlyOverOdds: prevData.overUnder.earlyOverOdds || m.overUnder.earlyOverOdds,
            earlyUnderOdds: prevData.overUnder.earlyUnderOdds || m.overUnder.earlyUnderOdds,
            lateLine: m.overUnder.lateLine || prevData.overUnder.lateLine,
            lateOverOdds: m.overUnder.lateOverOdds || prevData.overUnder.lateOverOdds,
            lateUnderOdds: m.overUnder.lateUnderOdds || prevData.overUnder.lateUnderOdds,
          },
        };

        const updatedReport = generateActuarialRuleReport(mergedMatchData);
        const confidenceShift = compareEarlyVsLateConfidence(
          mergedMatchData,
          earlyReportToCompare,
          updatedReport,
          earlyDataToCompare
        );

        if (confidenceShift.shiftType === 'INCREASED') incConfidenceCount++;
        else if (confidenceShift.shiftType === 'DECREASED') decConfidenceCount++;
        else stableConfidenceCount++;

        updatedQueue[existingIndex] = {
          ...existing,
          data: mergedMatchData,
          report: updatedReport,
          earlyDataSnapshot: earlyDataToCompare,
          earlyReportSnapshot: earlyReportToCompare,
          confidenceShift,
          status: 'done',
          timestamp: Date.now(),
          marketRecordedAt: Date.now(),
          isReviewed: existing.isReviewed,
          finalScore: existing.finalScore,
          isLocked: existing.isLocked,
        };
      } else {
        // Brand new match, add to queue (首次导入基石盘口)
        newCount++;
        const rep = generateActuarialRuleReport(m);
        
        // 仅当文本内明确抓取到双重盘口（如“欧初...即...”或“亚初...即...”）时，才在首次建立变轨比对
        const hasExplicitDualOdds =
          Boolean(
            m.asianHandicap.earlyHandicap &&
            m.asianHandicap.lateHandicap &&
            m.asianHandicap.earlyHandicap !== m.asianHandicap.lateHandicap
          ) ||
          Math.abs(m.asianHandicap.earlyHomeOdds - m.asianHandicap.lateHomeOdds) > 0.02 ||
          Math.abs(m.euroOdds.earlyWin - m.euroOdds.lateWin) > 0.02;

        let confidenceShift = hasExplicitDualOdds
          ? compareEarlyVsLateConfidence(m, undefined, rep)
          : undefined;

        if (confidenceShift) {
          if (confidenceShift.starChange > 0 && confidenceShift.shiftType !== 'INCREASED') {
            confidenceShift = { ...confidenceShift, shiftType: 'INCREASED' };
          } else if (confidenceShift.starChange < 0 && confidenceShift.shiftType !== 'DECREASED') {
            confidenceShift = { ...confidenceShift, shiftType: 'DECREASED' };
          }
        }

        if (confidenceShift?.shiftType === 'INCREASED') incConfidenceCount++;
        else if (confidenceShift?.shiftType === 'DECREASED') decConfidenceCount++;
        else if (confidenceShift) stableConfidenceCount++;

        updatedQueue.push({
          id: `batch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          sourceName: `导入场次_${home}vs${away}`,
          data: m,
          report: rep,
          earlyDataSnapshot: m, // 保存初盘快照，供晚盘二次导入时精准比对变轨
          earlyReportSnapshot: rep,
          marketRecordedAt: Date.now(),
          confidenceShift,
          status: 'done',
          timestamp: Date.now(),
        });
      }
    }

    latestQueueRef.current = updatedQueue;
    setBatchQueue(updatedQueue);

    const shiftDetailText = updatedCount > 0
      ? ` ｜ ⚡ 晚盘变轨：⬆️ 增加信心 ${incConfidenceCount} 场，⬇️ 减少信心 ${decConfidenceCount} 场，⏸️ 走势平稳 ${stableConfidenceCount} 场`
      : (newCount > 0 ? ` ｜ 📌 首次录入初盘基石已锁定（临场二次导入时自动比对变轨轨迹）` : '');

    setImportNotification({
      message: `智能差量导入完成：共抓取 ${matches.length} 场赛事`,
      details: protectedCount > 0
        ? `🔒 已封盘保护 ${protectedCount} 场（终盘快照与原预测 100% 冻结，未受覆盖），🔄 临场更新 ${updatedCount} 场，➕ 新增 ${newCount} 场${shiftDetailText}`
        : `🔄 更新 ${updatedCount} 场临场赛事盘口，➕ 新增 ${newCount} 场${shiftDetailText}`,
      protectedCount,
      updatedCount,
      newCount,
    });

    if (activeTab==='v7') setActiveTab('batch');
    setReportMode('single');
    setCalcMode('single');
    setAppNotice('分析队列新增 '+newCount+' 场，更新 '+updatedCount+' 场，保留 '+protectedCount+' 场。V7 定盘需要球探逐家快照。');

    // A locked fixture can have different prices from the incoming file.
    const first = updatedQueue[firstIndex];
    if (first) {
      setMatchData(first.data);
      setReport(first.report ?? generateActuarialRuleReport(first.data));
      setRawAiText('');
    }
  };

  // Auto-lock matches by kickoff time or by explicit target IDs (never naively locks everything)
  const handleAutoLockStartedMatches = (
    target?: string | string[] | { mode?: 'started' | 'cutoff' | 'exact' | 'ids'; cutoffTime?: string; ids?: string[] }
  ): number => {
    const now = Date.now();
    const targetIdsToLock = new Set<string>();

    if (Array.isArray(target)) {
      // Direct array of specific match IDs
      target.forEach((id) => targetIdsToLock.add(id));
    } else if (typeof target === 'object' && target !== null && Array.isArray(target.ids)) {
      // Structured object with explicit target IDs
      target.ids.forEach((id) => targetIdsToLock.add(id));
    } else {
      const targetStr = typeof target === 'string' ? target.trim() : '';

      for (const item of batchQueue) {
        if (item.isLocked) continue;
        const mTime = item.data.matchInfo.matchTime || '';
        if (!mTime || mTime === '临场') continue;

        if (targetStr && targetStr !== 'STARTED') {
          // Cutoff evaluation (e.g. "23:00" or "00:30")
          if (isMatchBeforeOrAtCutoff(mTime, targetStr, item.timestamp, 'lte')) {
            targetIdsToLock.add(item.id);
          }
        } else {
          // Default or 'STARTED': only lock matches whose real-world kickoff has actually arrived
          const details = parseKickoffDetails(mTime, item.timestamp, now);
          if (details.hasTime && details.isStarted) {
            targetIdsToLock.add(item.id);
          }
        }
      }
    }

    // Accurately compute count of unlocked matches to be locked
    let count = 0;
    for (const item of batchQueue) {
      if (!item.isLocked && targetIdsToLock.has(item.id)) {
        count++;
      }
    }

    if (count > 0) {
      setBatchQueue((prev) =>
        prev.map((item) => {
          if (item.isLocked) return item;
          if (targetIdsToLock.has(item.id)) {
            return {
              ...sealQueuePrediction(item, now),
              isLocked: true,
              lockedAt: item.lockedAt || new Date(now).toISOString(),
              lockedReason: '开赛封盘保护 (固化终盘)',
            };
          }
          return item;
        })
      );
    }

    return count;
  };

  const handleSaveCurrentSnapshot = () => {
    const now = Date.now();
    const { homeTeam, awayTeam, matchTime } = matchData.matchInfo;
    if (!homeTeam.trim() || !awayTeam.trim()) return '请先填写主客队。';
    const kickoff = snapshotKickoff(matchData);
    if (kickoff !== undefined && kickoff <= now) return '比赛已经开赛，无法补建赛前快照。';
    if (![matchData.euroOdds.lateWin, matchData.euroOdds.lateDraw, matchData.euroOdds.lateLoss].every(odds => odds > 1 && Number.isFinite(odds))) {
      return '请填写有效的三项晚盘欧赔。';
    }
    const existing = batchQueue.find(item => {
      const info = item.data.matchInfo;
      return normalizeTeamName(info.homeTeam) === normalizeTeamName(homeTeam) &&
        normalizeTeamName(info.awayTeam) === normalizeTeamName(awayTeam) &&
        (kickoff !== undefined ? snapshotKickoff(item.data) === kickoff : info.matchTime === matchTime);
    });
    if (existing?.isReviewed || existing?.finalScore) return '这场比赛已有赛果。';
    if (existing?.predictionSnapshot) return '这场比赛已保存原始快照。';
    const item = sealQueuePrediction({
      ...existing,
      id: existing?.id || `snapshot-${now}-${Math.random().toString(36).slice(2, 9)}`,
      data: matchData,
      report: generateActuarialRuleReport(matchData),
      rawAiText: undefined,
      confidenceShift: undefined,
      timestamp: existing?.timestamp ?? now,
      marketRecordedAt: now,
      status: 'done',
    }, now, true);
    if (!item.predictionSnapshot) return '当前数据无法保存为盘赔快照。';
    setBatchQueue(queue => existing
      ? queue.map(previous => previous.id === item.id && !previous.predictionSnapshot && !previous.isReviewed ? item : previous)
      : [item, ...queue]);
    return hasVerifiedSnapshot(item.predictionSnapshot)
      ? '已保存赛前快照，可在批量矩阵里查看。'
      : '已保存快照。缺少完整开赛时间，无法确认赛前留档。';
  };

  // A dated prediction snapshot remains sealed when unlocking older market records.
  const handleToggleLockMatch = (id: string) => {
    const now = Date.now();
    setBatchQueue(queue => queue.map(item => {
      if (item.id !== id || item.predictionSnapshot || item.isReviewed) return item;
      if (item.isLocked) return { ...item, isLocked: false, lockedAt: undefined, lockedReason: undefined };
      return { ...sealQueuePrediction(item, now, true), isLocked: true, lockedAt: new Date(now).toISOString(), lockedReason: '手动封盘' };
    }));
  };

  const handleBatchLockMatches = (lock: boolean) => {
    const now = Date.now();
    setBatchQueue(queue => queue.map(item => {
      if (item.predictionSnapshot || item.isReviewed || item.isLocked === lock) return item;
      if (!lock) return { ...item, isLocked: false, lockedAt: undefined, lockedReason: undefined };
      return { ...sealQueuePrediction(item, now, true), isLocked: true, lockedAt: new Date(now).toISOString(), lockedReason: '批量封盘' };
    }));
  };

  // Delete a single match from the batch queue
  const handleDeleteBatchMatch = (id: string) => {
    setBatchQueue((prev) => prev.filter((item) => item.id !== id));
  };

  // Record actual match score and automatically perform post-match evaluation and knowledge archiving
  const handleRecordScoreAndReview = (
    id: string,
    homeScore: number,
    awayScore: number,
    incidents: string = ''
  ) => {
    const targetItem = latestQueueRef.current.find((item) => item.id === id);
    if (!targetItem) return;

    const sealed = sealQueuePrediction(targetItem, Date.now());
    const rep = sealed.report || generateActuarialRuleReport(sealed.data);
    let review = buildPostMatchReview(
      targetItem.data,
      rep,
      homeScore,
      awayScore,
      incidents,
      targetItem.review?.salesDateOverride || targetItem.review?.salesDate,
      targetItem.timestamp,
      targetItem.review,
      sealed.predictionSnapshot
    );
    if (targetItem.review?.salesDateOverride) {
      review = calibrateReviewSalesDate({ ...review, salesDateOverride: targetItem.review.salesDateOverride });
    }
    // Persist into PostMatchReviews storage outside React's state updater
    if (!savePostMatchReview(review)) return;

    const nextItem: BatchMatchItem = {
      ...sealed,
      finalScore: `${homeScore}-${awayScore}`,
      isReviewed: true,
      isLocked: true, // Automatically lock once result is recorded
      review,
    };

    setBatchQueue((prev) =>
      prev.map((item) => (item.id === id ? nextItem : item))
    );
  };

  const handleSelectBatchMatch = (match: FullMatchData) => {
    setReportMode('single');
    handleSelectMatchKeepTab(match);
    setActiveTab('report');
  };

  // Switch active match while strictly keeping the current tab (e.g. staying in calculator, review, etc.)
  const handleSelectMatchKeepTab = (match: FullMatchData) => {
    setMatchData(match);
    setRawAiText('');
    const item = selectedFixture(batchQueue,match);
    setReport(item?.report || generateActuarialRuleReport(match));
    if (item?.id.startsWith('titan-')) {
      const source = workspace.entries.find(entry=>'titan-'+entry.snapshot.id===item.id);
      if (source) setV7Day(source.snapshot.day);
    }
  };

  // Batch analyze all matches in queue and render them
  const handleBatchAnalyzeAll = async () => {
    if (batchQueue.length === 0) return;
    setIsBatchAnalyzing(true);
    setActiveTab('batch');

    // Instantly compute deterministic actuarial rule report & sanitize confidence shifts for all matches
    const updatedQueue: BatchMatchItem[] = sanitizeAndRecalibrateQueue(batchQueue).map((item) => ({
      ...item,
      status: 'done',
    }));

    setBatchQueue(updatedQueue);
    // Simulate minor async processing for smooth UI feedback
    await new Promise((r) => setTimeout(r, 400));
    setIsBatchAnalyzing(false);
  };

  const realQueueMatches = batchQueue.filter(
    (item) => !item.id.startsWith('preset-') && !PRESET_CASES.some((c) => c.id === item.id)
  );

  const activeSelectorValue = (() => {
    const foundQueue = selectedFixture(realQueueMatches,matchData);
    if (foundQueue) return `batch-${foundQueue.id}`;
    const foundPreset = PRESET_CASES.find(
      (p) =>
        p.data.matchInfo.homeTeam === matchData.matchInfo.homeTeam &&
        p.data.matchInfo.awayTeam === matchData.matchInfo.awayTeam
    );
    return foundPreset ? `preset-${foundPreset.id}` : '';
  })();

  const handleWorkspaceMatchSwitch = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const val = e.target.value;
    if (!val) return;
    if (val.startsWith('batch-')) {
      const matchId = val.replace('batch-', '');
      const item = batchQueue.find((b) => b.id === matchId);
      if (item) {
        handleSelectMatchKeepTab(item.data);
        setCalcMode('single');
        setReportMode('single');
      }
    } else if (val.startsWith('preset-')) {
      const presetId = val.replace('preset-', '');
      const preset = PRESET_CASES.find((p) => p.id === presetId);
      if (preset) handleSelectPreset(preset);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans">
      {/* Header */}
      <Header
        onSelectPreset={handleSelectPreset}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        onReset={handleReset}
        isAiAnalyzing={isLoading}
        onOpenUploadModal={() => setIsUploadModalOpen(true)}
        batchCount={batchQueue.length}
        batchQueue={batchQueue}
        currentMatch={matchData}
        onSelectMatch={handleSelectMatchKeepTab}
      />

      {/* Contextual Workspace Strip (Match switcher, active context metadata, reset action) */}
      {activeTab !== 'v7' && <div className="border-b border-slate-800/70 bg-slate-900/50">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-2 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="relative">
              <select
                aria-label="切换分析场次"
                value={activeSelectorValue}
                onChange={handleWorkspaceMatchSwitch}
                className="h-8 appearance-none bg-slate-950 text-xs font-medium text-slate-200 border border-slate-800 hover:border-slate-700 rounded-md pl-2.5 pr-7 focus:outline-none focus:border-emerald-500/60 cursor-pointer min-w-[210px] max-w-[320px] truncate transition-colors"
              >
                <option value="" disabled>
                  {realQueueMatches.length > 0
                    ? `切换实战场次 (${realQueueMatches.length} 场)`
                    : '选择场次或教学案例'}
                </option>
                {realQueueMatches.length > 0 && (
                  <optgroup label={`实战队列 (${realQueueMatches.length} 场)`}>
                    {realQueueMatches.map((item, idx) => (
                      <option key={item.id} value={`batch-${item.id}`}>
                        #{idx + 1} {item.data.matchInfo.homeTeam} vs {item.data.matchInfo.awayTeam} · {item.data.matchInfo.matchTime || item.data.matchInfo.league || '常规'}
                      </option>
                    ))}
                  </optgroup>
                )}
                <optgroup label="经典操盘教学案例">
                  {PRESET_CASES.map((c) => (
                    <option key={c.id} value={`preset-${c.id}`}>
                      {c.tag} · {c.name.split('：')[0]}
                    </option>
                  ))}
                </optgroup>
              </select>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" />
            </div>

            {(activeTab!=='batch' || !!realQueueMatches.length) && matchData.matchInfo.homeTeam && matchData.matchInfo.awayTeam && (
              <div className="hidden md:flex items-center gap-2 text-xs text-slate-400 truncate">
                <span className="text-slate-300 font-medium">
                  {matchData.matchInfo.homeTeam} vs {matchData.matchInfo.awayTeam}
                </span>
                <span aria-hidden="true" className="text-slate-600">·</span>
                <span>{matchData.matchInfo.league || '常规联赛'}</span>
                {matchData.matchInfo.matchTime && (
                  <>
                    <span aria-hidden="true" className="text-slate-600">·</span>
                    <span className="font-mono text-slate-400">{matchData.matchInfo.matchTime}</span>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3 text-xs">
            <WorkbenchArchive entries={workspace.entries} loaded={workspace.loaded} empty={!realQueueMatches.length} preferredDay={v7Day} onImport={loadWorkbench}/>
            <button type="button" className="text-teal-300 hover:underline" onClick={() => setActiveTab('v7')}>
              返回 V7 定盘
            </button>
            <span className="hidden sm:inline text-slate-500 font-mono">
              队列 {batchQueue.length} 场
            </span>
            <button
              type="button"
              onClick={handleReset}
              className="h-8 px-2.5 rounded-md text-xs font-medium text-slate-400 hover:text-slate-100 hover:bg-slate-800/80 border border-slate-800 hover:border-slate-700 inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              title="清空当前单场盘面表单"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>重置盘面</span>
            </button>
          </div>
        </div>
      </div>}

      {workspace.error && <p role="alert" className="p-3 text-sm text-amber-300">{workspace.error}</p>}
      {storageWarning && (
        <div role="alert" className="max-w-[1440px] w-full mx-auto px-4 sm:px-6 lg:px-8 pt-4">
          <div className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-4 py-2.5 text-xs text-rose-200 flex items-start justify-between gap-3">
            <span>{storageWarning}</span>
            <button type="button" onClick={() => setStorageWarning(null)} className="shrink-0 text-rose-300 hover:text-white cursor-pointer">关闭</button>
          </div>
        </div>
      )}

      {appNotice && (
        <div role="status" className="max-w-[1440px] w-full mx-auto px-4 sm:px-6 lg:px-8 pt-4">
          <div className="rounded-lg border border-amber-500/35 bg-amber-950/40 px-4 py-2.5 text-xs text-amber-200 flex items-start justify-between gap-3">
            <span>{appNotice}</span>
            <button type="button" onClick={() => setAppNotice(null)} className="shrink-0 text-amber-300 hover:text-white cursor-pointer">关闭</button>
          </div>
        </div>
      )}

      {/* Main Terminal Body */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-4 sm:px-6 lg:px-8 py-6">
        {activeTab === 'v7' && (
          <Suspense fallback={<p className="text-sm text-slate-400">正在读取 V7 档案…</p>}>
            <V7Desk workspace={workspace} onSelectDay={selectArchiveDay} onImport={importTitan} queue={batchQueue} onWorkbench={loadWorkbench} />
          </Suspense>
        )}
        {/* SCENARIO 1: FULL-WIDTH WORKSPACE TABS (Batch Matrix, Post-Match Review, Model KB) */}
        {(activeTab === 'batch' || activeTab === 'review' || activeTab === 'models') && (
          <div className="w-full space-y-6">
            <Suspense fallback={<div className="py-16 text-center text-xs text-slate-500">模块加载中…</div>}>
            {activeTab === 'batch' && (
              <BatchMatrixDashboard
                queue={batchQueue}
                onSelectMatch={handleSelectBatchMatch}
                onDeleteMatch={handleDeleteBatchMatch}
                onClearQueue={() => setBatchQueue([])}
                onOpenUploadModal={() => setIsUploadModalOpen(true)}
                onBatchAnalyzeAll={handleBatchAnalyzeAll}
                isBatchAnalyzing={isBatchAnalyzing}
                onToggleLockMatch={handleToggleLockMatch}
                onBatchLockMatches={handleBatchLockMatches}
                onAutoLockStartedMatches={handleAutoLockStartedMatches}
                importNotification={importNotification}
                onDismissNotification={() => setImportNotification(null)}
                onRecordScoreAndReview={handleRecordScoreAndReview}
                onNavigateToReview={() => setActiveTab('review')}
                onResetToPresets={handleResetToPresets}
                onPurgePresets={handlePurgePresets}
                onImportQueue={handleImportQueue}
              />
            )}

            {activeTab === 'review' && (
              <ReviewEvolutionView
                queue={batchQueue}
                currentMatch={matchData}
                currentReport={report}
                onUpdateQueue={setBatchQueue}
                entries={workspace.entries}
                preferredDay={v7Day}
                onSelectMatch={handleSelectMatchKeepTab}
              />
            )}

            {activeTab === 'models' && (
              <ModelKnowledgeBase
                onLoadPreset={handleSelectPreset}
                currentMatch={matchData}
                currentReport={report}
                batchQueue={batchQueue}
                onSelectMatch={handleSelectMatchKeepTab}
                onNavigateToWorkbench={() => {setReportMode('single');setActiveTab('report');}}
              />
            )}
            </Suspense>
          </div>
        )}

        {/* SCENARIO 2: INDEPENDENT FULL-WIDTH BATCH DISPLAY OR SYNCHRONIZED TWO-COLUMN WORKSPACE */}
        {(activeTab === 'report' || activeTab === 'calculator') && (
          (activeTab === 'report' ? reportMode === 'batch' : calcMode === 'batch') ? (
            /* Independent Full-Width Page: Hides the single-match input form to prevent data desync */
            <div className="w-full space-y-6">
              {activeTab === 'report' && (
                <ActuarialReport
                  report={report}
                  rawAiText={rawAiText}
                  matchData={matchData}
                  isLoading={isLoading}
                  onNavigateToReview={() => setActiveTab('review')}
                  batchQueue={batchQueue}
                  onSelectMatch={handleSelectMatchKeepTab}
                  reportMode={reportMode}
                  onReportModeChange={setReportMode}
                />
              )}

              {activeTab === 'calculator' && (
                <DataCalculations
                  metrics={report.metrics}
                  matchData={matchData}
                  matches={batchQueue.map((b) => b.data)}
                  batchQueue={batchQueue}
                  onSelectMatch={handleSelectMatchKeepTab}
                  calcMode={calcMode}
                  onCalcModeChange={setCalcMode}
                />
              )}
            </div>
          ) : (
            /* Synchronized 2-Column Workbench: Left input form (5 cols) + Right report/calculator (7 cols) 100% matched */
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              {/* Left Column: Data Input and Form (5 cols on lg) - 100% Synchronized with Current Match */}
              <div className="lg:col-span-5 space-y-4">
                <MatchInputForm
                  onTitanImport={importTitan}
                  data={matchData}
                  onChange={setMatchData}
                  onSubmit={() => handleAnalyze(matchData)}
                  onSaveSnapshot={handleSaveCurrentSnapshot}
                  isLoading={isLoading}
                  onSelectPreset={handleSelectPreset}
                  onOpenUploadModal={() => setIsUploadModalOpen(true)}
                  onBatchAnalyzeAll={handleBatchAnalyzeAll}
                  batchCount={batchQueue.length}
                />
              </div>

              {/* Right Column: Actuarial Report or Math Calculator (7 cols on lg) */}
              <div className="lg:col-span-7">
                {activeTab === 'report' && (
                  <ActuarialReport
                    report={report}
                    rawAiText={rawAiText}
                    matchData={matchData}
                    isLoading={isLoading}
                    onNavigateToReview={() => setActiveTab('review')}
                    batchQueue={batchQueue}
                    onSelectMatch={handleSelectMatchKeepTab}
                    reportMode={reportMode}
                    onReportModeChange={setReportMode}
                  />
                )}

                {activeTab === 'calculator' && (
                  <DataCalculations
                    metrics={report.metrics}
                    matchData={matchData}
                    matches={batchQueue.map((b) => b.data)}
                    batchQueue={batchQueue}
                    onSelectMatch={handleSelectMatchKeepTab}
                    calcMode={calcMode}
                    onCalcModeChange={setCalcMode}
                  />
                )}
              </div>
            </div>
          )
        )}
      </main>

      {/* Attachment Upload & Batch Modal */}
      <AttachmentUploadModal
        isOpen={isUploadModalOpen}
        pending={workspace.pending}
        onClose={() => setIsUploadModalOpen(false)}
        onImageAnalyzed={handleImageAnalyzed}
        onBatchImported={handleBatchImported}
        onTitanImported={importTitan}
      />

      {/* In-app confirmation modal for resetting to teaching presets */}
      {showResetPresetsConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm">
          <div className="w-full max-w-md bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-800 flex items-center gap-2.5">
              <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0" />
              <h3 className="text-sm font-bold text-white">确认载入教学预设案例</h3>
            </div>
            <div className="px-5 py-4 text-xs text-slate-300 leading-relaxed">
              确定要载入官方 5 场经典教学预设案例吗？当前队列中的比赛将被重置为教学用例（曼城、皇马、利物浦、拉齐奥、多特蒙德）。
            </div>
            <div className="px-5 py-3 border-t border-slate-800 bg-slate-950/60 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowResetPresetsConfirm(false)}
                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 cursor-pointer"
              >
                取消
              </button>
              <button
                type="button"
                onClick={confirmResetToPresets}
                className="px-3.5 py-1.5 rounded-lg text-xs font-bold bg-amber-500 hover:bg-amber-400 text-slate-950 cursor-pointer"
              >
                确认载入
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Quiet Institutional Footer */}
      <footer className="border-t border-slate-800/80 bg-slate-950 py-4 text-xs text-slate-500">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-2">
          <span>财富经精算工作台 · 欧亚盘赔博弈与复盘系统</span>
          <span className="text-slate-600">早盘看意图 · 临场看风控 · 复盘看证伪</span>
        </div>
      </footer>
    </div>
  );
}
