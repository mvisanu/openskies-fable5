// Best challenge scores in localStorage. Every storage access is guarded —
// spec says no-op (never throw) when storage is unavailable.
import type { ChallengeId, ChallengeScore } from '../types';

const KEY = 'openskies.scores.v1';

type ScoreTable = Partial<Record<ChallengeId, ChallengeScore>>;

function load(): ScoreTable {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return {};
    return parsed as ScoreTable;
  } catch {
    return {};
  }
}

function save(table: ScoreTable): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(table));
  } catch {
    /* storage unavailable — no-op */
  }
}

/** Best recorded score for a challenge, or null if none yet. */
export function getBest(id: ChallengeId): ChallengeScore | null {
  const entry = load()[id];
  if (!entry || typeof entry.score !== 'number' || !isFinite(entry.score)) return null;
  return entry;
}

/**
 * Submit a score. Returns true if it is a new best (and was stored).
 * 'landing': higher score is better. 'rings': lower is better (elapsed seconds).
 */
export function submit(id: ChallengeId, score: ChallengeScore): boolean {
  const best = getBest(id);
  const better =
    best === null ||
    (id === 'rings' ? score.score < best.score : score.score > best.score);
  if (!better) return false;
  const table = load();
  table[id] = score;
  save(table);
  return true;
}
