import type { MatchBudget, SearchBudgets } from '../match';

export const DEFAULT_SEARCH_BUDGETS: SearchBudgets = {
  literalCandidateCap: 10_000, maxTextHits: 100_000, postingsVisitBudget: 250_000,
  queryDeadlineMs: 500, queryTextBudgetChars: 16_000_000,
};

export interface SqliteQueryBudget extends MatchBudget {
  candidatesLeft: number;
}

export function deadlineFromMs(ms: number): number {
  return ms > 0 ? Date.now() + ms : Number.POSITIVE_INFINITY;
}

export function queryBudget(
  budgets: SearchBudgets,
  deadlineAt = deadlineFromMs(budgets.queryDeadlineMs),
): SqliteQueryBudget {
  const maxCap = budgets.literalCandidateCap === 0 || budgets.maxTextHits === 0
    ? Number.POSITIVE_INFINITY
    : Math.max(budgets.literalCandidateCap, budgets.maxTextHits);
  return { deadlineAt, textCharsLeft: budgets.queryTextBudgetChars, candidatesLeft: maxCap };
}

export async function beforeDeadline<T>(work: Promise<T>, deadlineAt: number): Promise<T | undefined> {
  if (!Number.isFinite(deadlineAt)) return work;
  void work.catch(() => {});
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) return undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), remaining);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
