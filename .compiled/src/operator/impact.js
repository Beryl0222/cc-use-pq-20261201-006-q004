import { ContractError, digest } from "../contract.js";
import { planPages, runPage } from "./execute.js";
import { templateContentFingerprint } from "./weights.js";
import { reduceRegion, resolveRegion } from "./weights.js";
function stats(pool) {
    return {
        referenceWeight: pool.referenceWeight.toString(10),
        effectiveWeight: pool.effectiveWeight.toString(10),
        mass: pool.mass.toString(10),
        pixels: pool.pixels,
    };
}
function delta(before, after) {
    return {
        referenceWeight: (after.referenceWeight - before.referenceWeight).toString(10),
        effectiveWeight: (after.effectiveWeight - before.effectiveWeight).toString(10),
        mass: (after.mass - before.mass).toString(10),
    };
}
/**
 * 核对一段模板权重画错后，所有平移实例的覆盖与质量变化。
 * current/candidate 必须同尺寸；pages 为可选原图（不持久化），用于区分
 * 理论影响窗口与因裁边/掩码而实际未变化的窗口。工作量受同一预算约束。
 */
export function analyzeTemplateImpact(input) {
    const { current, candidate, pages, budget } = input;
    if (current.width !== candidate.width || current.height !== candidate.height) {
        throw new ContractError("invalid_input", "模板核对要求新旧模板保持相同网格尺寸", 422);
    }
    if (current.weights.length !== candidate.weights.length) {
        throw new ContractError("invalid_input", "模板权重长度与网格尺寸不一致", 422);
    }
    const changedCells = [];
    for (let index = 0; index < current.weights.length; index++) {
        if (current.weights[index] !== candidate.weights[index]) {
            changedCells.push({
                x: index % current.width,
                y: Math.floor(index / current.width),
                index,
                before: current.weights[index],
                after: candidate.weights[index],
            });
        }
    }
    const currentContent = templateContentFingerprint(current);
    const refFilter = new Map((input.layoutRefs ?? []).map(ref => [`${ref.id}:${ref.revision}`, ref]));
    const layouts = input.layouts.filter(layout => refFilter.size === 0 || refFilter.has(`${layout.id}:${layout.revision}`));
    const usages = [];
    for (const layout of layouts) {
        for (const question of layout.questions) {
            for (const choice of question.choices) {
                if (!choice.weighted) {
                    continue;
                }
                ["core", "ring"].forEach(region => {
                    const placement = choice.weighted[region];
                    const def = layout.templates.find(template => template.id === placement.template);
                    if (!def || def.id !== current.id || templateContentFingerprint(def) !== currentContent) {
                        return;
                    }
                    usages.push({
                        layout, questionId: question.id, choiceId: choice.id, region,
                        placement, currentDef: def, candidateDef: candidate,
                    });
                });
            }
        }
    }
    const instances = [];
    let theoreticalWindowCount = 0;
    let changedWindowCount = 0;
    let unchangedWindowCount = 0;
    for (const usage of usages) {
        const templateMapBefore = new Map(usage.layout.templates.map(t => [t.id, t]));
        // 候选模板以同一 id 提供给解析器；构造仅用于本次核对的定义映射。
        const candidateMap = new Map(usage.layout.templates.map(t => [t.id, t]));
        candidateMap.set(current.id, candidate);
        const beforeRegion = resolveRegion(usage.choiceId, usage.region, usage.placement, templateMapBefore, usage.layout);
        const afterRegion = resolveRegion(usage.choiceId, usage.region, usage.placement, candidateMap, usage.layout);
        const overriddenIndices = new Set(beforeRegion.overrides.keys());
        const effectiveChanges = changedCells.filter(cell => !overriddenIndices.has(cell.index));
        const overriddenChangedCells = changedCells
            .filter(cell => overriddenIndices.has(cell.index))
            .map(cell => ({
            index: cell.index, x: cell.x, y: cell.y,
            instanceWeight: beforeRegion.overrides.get(cell.index),
        }));
        const theoretical = effectiveChanges.length > 0;
        if (theoretical) {
            theoreticalWindowCount++;
        }
        const pageResults = [];
        for (const page of pages) {
            const beforePool = reduceRegion(page, beforeRegion);
            const afterPool = reduceRegion(page, afterRegion);
            const changed = beforePool.effectiveWeight !== afterPool.effectiveWeight || beforePool.mass !== afterPool.mass;
            const reasons = new Set();
            let changedCellsOnPage = 0;
            for (const cellChange of effectiveChanges) {
                // 用改动单元格在实例中的参考坐标（模板网格坐标 + 平移）判断页面归属。
                const rx = usage.placement.x + cellChange.x;
                const ry = usage.placement.y + cellChange.y;
                const px = rx + page.dx;
                const py = ry + page.dy;
                if (px < 0 || px >= page.width || py < 0 || py >= page.height) {
                    reasons.add("clipped");
                    continue;
                }
                if (page.logits[py * page.width + px] === null) {
                    reasons.add("masked");
                    continue;
                }
                changedCellsOnPage++;
            }
            if (theoretical && !changed) {
                unchangedWindowCount++;
            }
            if (changed) {
                changedWindowCount++;
            }
            pageResults.push({
                pageId: page.id,
                changedCellsOnPage,
                changed,
                unchangedReasons: changed ? [] : [...reasons],
                before: stats(beforePool),
                after: stats(afterPool),
                delta: delta(beforePool, afterPool),
            });
        }
        instances.push({
            layout: { id: usage.layout.id, revision: usage.layout.revision },
            questionId: usage.questionId,
            choiceId: usage.choiceId,
            region: usage.region,
            templateId: current.id,
            templateRevision: current.revision,
            placement: { x: usage.placement.x, y: usage.placement.y },
            changedCells,
            effectiveChangedIndices: effectiveChanges.map(cell => cell.index),
            overriddenChangedCells,
            theoretical,
            pageResults,
        });
    }
    // 题目级判读影响：对受影响版式分别用原模板与候选模板跑精确稀疏路径。
    const questionEffects = [];
    let workUnits = 0;
    const affectedLayouts = new Map();
    for (const usage of usages) {
        affectedLayouts.set(`${usage.layout.id}:${usage.layout.revision}`, usage.layout);
    }
    for (const layout of affectedLayouts.values()) {
        if (pages.length === 0) {
            continue;
        }
        const beforePlans = planPages(layout, [...pages], "sparse", budget);
        workUnits += beforePlans.reduce((sum, plan) => sum + plan.reservedVisits, 0);
        const patched = structuredClone(layout);
        const target = patched.templates.find(t => t.id === current.id && templateContentFingerprint(t) === currentContent);
        if (target) {
            target.width = candidate.width;
            target.height = candidate.height;
            target.weights = [...candidate.weights];
            target.revision = candidate.revision;
        }
        const afterPlans = planPages(patched, [...pages], "sparse", budget);
        workUnits += afterPlans.reduce((sum, plan) => sum + plan.reservedVisits, 0);
        const beforeResults = beforePlans.map(plan => runPage(layout, plan));
        const afterResults = afterPlans.map(plan => runPage(patched, plan));
        const affectedQuestions = new Set(usages.filter(u => u.layout === layout).map(u => u.questionId));
        pages.forEach((page, pageIndex) => {
            const beforePage = beforeResults[pageIndex];
            const afterPage = afterResults[pageIndex];
            for (const questionId of affectedQuestions) {
                const beforeQ = beforePage.questions.find(q => q.id === questionId);
                const afterQ = afterPage.questions.find(q => q.id === questionId);
                const beforeDigest = digestQuestion(beforeQ);
                const afterDigest = digestQuestion(afterQ);
                questionEffects.push({
                    layout: { id: layout.id, revision: layout.revision },
                    page: page.id,
                    question: questionId,
                    beforeKind: beforeQ.kind,
                    afterKind: afterQ.kind,
                    beforeReasons: [...beforeQ.reasons],
                    afterReasons: [...afterQ.reasons],
                    changed: beforeDigest !== afterDigest,
                    beforeDigest,
                    afterDigest,
                });
            }
        });
    }
    if (workUnits > budget.visits) {
        throw new ContractError("operator_budget", `模板核对工作量 ${workUnits} 超过整批预算 ${budget.visits} 单位`, 422);
    }
    return {
        current: { id: current.id, revision: current.revision, fingerprint: fingerprintOf(current) },
        candidate: { id: candidate.id, revision: candidate.revision, fingerprint: fingerprintOf(candidate) },
        width: current.width,
        height: current.height,
        changedCells,
        layoutCount: layouts.length,
        instanceCount: usages.length,
        theoreticalWindowCount,
        changedWindowCount,
        unchangedWindowCount,
        instances,
        questionEffects,
        workUnits,
        budget: { ...budget },
        withinBudget: workUnits <= budget.visits,
    };
}
function fingerprintOf(def) {
    // 与 weights.templateFingerprint 相同的规范化摘要（含标识与修订）。
    return digest({ id: def.id, revision: def.revision, width: def.width, height: def.height, weights: def.weights });
}
function digestQuestion(question) {
    return digest(question);
}
