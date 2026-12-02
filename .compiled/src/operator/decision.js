import { PROBABILITY_SCALE } from "./kernels.js";
import { coverageMeets, exactChoiceScore } from "./weights.js";
function mean(count, sum) {
    if (!count) {
        return null;
    }
    return sum / count / PROBABILITY_SCALE;
}
export function roundScore(value) {
    return Math.round(value * 1_000_000) / 1_000_000;
}
export function evidence(choiceId, window, pool) {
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
function ratioToNumberSafe(numerator, denominator) {
    const scale = 1000000000000n;
    return Number((numerator * scale) / denominator) / 1e12;
}
/** 由精确加权归约结果构造选项证据；分数走 BigInt 六位四舍五入。 */
export function weightedEvidence(choiceId, corePool, ringPool, coreRegion, ringRegion) {
    const coreMean = corePool.effectiveWeight === 0n
        ? null
        : ratioToNumberSafe(corePool.mass, corePool.effectiveWeight * BigInt(PROBABILITY_SCALE));
    const ringMean = ringPool.effectiveWeight === 0n
        ? null
        : ratioToNumberSafe(ringPool.mass, ringPool.effectiveWeight * BigInt(PROBABILITY_SCALE));
    const score = exactChoiceScore(corePool, ringPool);
    const view = (pool, region) => ({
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
function coverageSatisfied(choice, minCoverage) {
    if (choice.weighted) {
        return coverageMeets(BigInt(choice.weighted.core.effectiveWeight), BigInt(choice.weighted.core.referenceWeight), minCoverage)
            && coverageMeets(BigInt(choice.weighted.ring.effectiveWeight), BigInt(choice.weighted.ring.referenceWeight), minCoverage);
    }
    return choice.coreValid / choice.coreSize >= minCoverage
        && choice.ringValid / choice.ringSize >= minCoverage;
}
export function decide(question, rule, choices) {
    const reasons = new Set();
    const marked = [];
    for (const choice of choices) {
        if (choice.score === null || !coverageSatisfied(choice, rule.minCoverage)) {
            reasons.add("coverage");
        }
        else if (choice.score >= rule.markAbove) {
            marked.push(choice);
        }
        else if (choice.score > rule.clearBelow) {
            reasons.add("uncertain");
        }
    }
    if (marked.length > question.maxMarks) {
        reasons.add("too_many_marks");
    }
    if (question.maxMarks === 1 && marked.length === 1) {
        const best = marked[0];
        const nearest = Math.max(0, ...choices.filter(choice => choice !== best).map(choice => choice.score ?? 0));
        if (roundScore(best.score - nearest) < rule.singleMargin) {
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
