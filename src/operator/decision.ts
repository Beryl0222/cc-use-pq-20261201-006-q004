import type { Window } from "./geometry.js";
import { PROBABILITY_SCALE } from "./kernels.js";
import type { WindowPool } from "./kernels.js";
import type { Question, Rule } from "./layout.js";
import { coverageMeets, exactChoiceScore } from "./weights.js";
import type { ExactRegionPool, ResolvedRegion } from "./weights.js";

export interface WeightedEvidenceView {
  /** 有效权重和（覆盖率分子），十进制 BigInt 字符串。 */
  effectiveWeight: string;
  /** 参考权重和（覆盖率分母），十进制 BigInt 字符串。 */
  referenceWeight: string;
  /** 精确概率质量 Σ w*q，十进制 BigInt 字符串。 */
  mass: string;
  /** 实际观测到的正权重像素数。 */
  observedPixels: number;
  /** 模板网格单元格总数（含零权重）。 */
  referenceCells: number;
  /** 参考域中正权重单元格数（应用实例补丁后）。 */
  nonzeroCells: number;
}

export interface ChoiceEvidence {
  id: string;
  coreValid: number;
  coreSize: number;
  ringValid: number;
  ringSize: number;
  coreMean: number | null;
  ringMean: number | null;
  score: number | null;
  /** 加权模板版式的精确权重与质量证据；旧矩形版式缺省。 */
  weighted?: {
    core: WeightedEvidenceView;
    ring: WeightedEvidenceView;
  };
  /** 以下扁平字段与 weighted.* 同义，便于逐项核对与跨路径比对。 */
  coreWeight?: string;
  coreReferenceWeight?: string;
  coreMass?: string;
  ringWeight?: string;
  ringReferenceWeight?: string;
  ringMass?: string;
}

export type DecisionKind = "blank" | "marked" | "review";
export type ReviewReason = "coverage" | "uncertain" | "close_single" | "too_many_marks";

export interface QuestionResult {
  id: string;
  kind: DecisionKind;
  reasons: ReviewReason[];
  marks: string[];
  choices: ChoiceEvidence[];
}

function mean(count: number, sum: number): number | null {
  if (!count) {
    return null;
  }
  return sum / count / PROBABILITY_SCALE;
}

export function roundScore(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function evidence(choiceId: string, window: Window, pool: WindowPool): ChoiceEvidence {
  const coreMean = mean(pool.core.count, pool.core.sum);
  const ringMean = mean(pool.ring.count, pool.ring.sum);
  return {
    id: choiceId,
    coreValid: pool.core.count,
    coreSize: window.coreSize,
    ringValid: pool.ring.count,
    ringSize: window.ringSize,
    coreMean,
    ringMean,
    score: coreMean === null || ringMean === null ? null : roundScore(Math.max(0, coreMean - ringMean)),
  };
}

/** 把精确有理均值近似为 Number，仅用于展示；判读分数使用 BigInt 精确舍入。 */
function ratioToNumberSafe(numerator: bigint, denominator: bigint): number {
  const scale = 1_000_000_000_000n;
  return Number((numerator * scale) / denominator) / 1e12;
}

/** 由精确加权归约结果构造选项证据；分数走 BigInt 六位四舍五入。 */
export function weightedEvidence(
  choiceId: string,
  corePool: ExactRegionPool,
  ringPool: ExactRegionPool,
  coreRegion: ResolvedRegion,
  ringRegion: ResolvedRegion,
): ChoiceEvidence {
  const coreMean = corePool.effectiveWeight === 0n
    ? null
    : ratioToNumberSafe(corePool.mass, corePool.effectiveWeight * BigInt(PROBABILITY_SCALE));
  const ringMean = ringPool.effectiveWeight === 0n
    ? null
    : ratioToNumberSafe(ringPool.mass, ringPool.effectiveWeight * BigInt(PROBABILITY_SCALE));
  const score = exactChoiceScore(corePool, ringPool);
  const view = (pool: ExactRegionPool, region: ResolvedRegion): WeightedEvidenceView => ({
    effectiveWeight: pool.effectiveWeight.toString(10),
    referenceWeight: pool.referenceWeight.toString(10),
    mass: pool.mass.toString(10),
    observedPixels: pool.pixels,
    referenceCells: region.gridCells,
    nonzeroCells: region.cells.length,
  });
  return {
    id: choiceId,
    // 计数维度保留观测像素数与参考非零单元格数，便于逐像素参照核对。
    coreValid: corePool.pixels,
    coreSize: coreRegion.cells.length,
    ringValid: ringPool.pixels,
    ringSize: ringRegion.cells.length,
    coreMean,
    ringMean,
    score,
    weighted: { core: view(corePool, coreRegion), ring: view(ringPool, ringRegion) },
    coreWeight: corePool.effectiveWeight.toString(10),
    coreReferenceWeight: corePool.referenceWeight.toString(10),
    coreMass: corePool.mass.toString(10),
    ringWeight: ringPool.effectiveWeight.toString(10),
    ringReferenceWeight: ringPool.referenceWeight.toString(10),
    ringMass: ringPool.mass.toString(10),
  };
}

function coverageSatisfied(choice: ChoiceEvidence, minCoverage: number): boolean {
  if (choice.weighted) {
    return coverageMeets(BigInt(choice.weighted.core.effectiveWeight), BigInt(choice.weighted.core.referenceWeight), minCoverage)
      && coverageMeets(BigInt(choice.weighted.ring.effectiveWeight), BigInt(choice.weighted.ring.referenceWeight), minCoverage);
  }
  return choice.coreValid / choice.coreSize >= minCoverage
    && choice.ringValid / choice.ringSize >= minCoverage;
}

export function decide(question: Question, rule: Rule, choices: ChoiceEvidence[]): QuestionResult {
  const reasons = new Set<ReviewReason>();
  const marked: ChoiceEvidence[] = [];
  for (const choice of choices) {
    if (choice.score === null || !coverageSatisfied(choice, rule.minCoverage)) {
      reasons.add("coverage");
    } else if (choice.score >= rule.markAbove) {
      marked.push(choice);
    } else if (choice.score > rule.clearBelow) {
      reasons.add("uncertain");
    }
  }
  if (marked.length > question.maxMarks) {
    reasons.add("too_many_marks");
  }
  if (question.maxMarks === 1 && marked.length === 1) {
    const best = marked[0];
    const nearest = Math.max(0, ...choices.filter(choice => choice !== best).map(choice => choice.score ?? 0));
    if (roundScore(best.score! - nearest) < rule.singleMargin) {
      reasons.add("close_single");
    }
  }
  if (reasons.size) {
    return { id: question.id, kind: "review", reasons: [...reasons], marks: [], choices };
  }
  return {
    id: question.id,
    kind: marked.length ? "marked" : "blank",
    reasons: [],
    marks: marked.map(choice => choice.id),
    choices,
  };
}
