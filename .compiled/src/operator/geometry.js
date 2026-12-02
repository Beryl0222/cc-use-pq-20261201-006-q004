import { area, expand } from "./layout.js";
import { resolveRegion } from "./weights.js";
function clipped(rect, page) {
    function bound(value, offset, limit) {
        return Math.max(0, Math.min(limit, value + offset));
    }
    return {
        x0: bound(rect.x0, page.dx, page.width),
        x1: bound(rect.x1, page.dx, page.width),
        y0: bound(rect.y0, page.dy, page.height),
        y1: bound(rect.y1, page.dy, page.height),
    };
}
function unionRect(a, b) {
    return {
        x0: Math.min(a.x0, b.x0),
        y0: Math.min(a.y0, b.y0),
        x1: Math.max(a.x1, b.x1),
        y1: Math.max(a.y1, b.y1),
    };
}
function bandParts(core, outer) {
    return [
        { x0: outer.x0, x1: outer.x1, y0: outer.y0, y1: core.y0 },
        { x0: outer.x0, x1: outer.x1, y0: core.y1, y1: outer.y1 },
        { x0: outer.x0, x1: core.x0, y0: core.y0, y1: core.y1 },
        { x0: core.x1, x1: outer.x1, y0: core.y0, y1: core.y1 },
    ];
}
function gridBounds(placement, template) {
    return { x0: placement.x, y0: placement.y, x1: placement.x + template.width, y1: placement.y + template.height };
}
function windowFor(choice, page, layout) {
    if (choice.weighted) {
        const templateMap = new Map(layout.templates.map(template => [template.id, template]));
        const coreRegion = resolveRegion(choice.id, "core", choice.weighted.core, templateMap, layout);
        const ringRegion = resolveRegion(choice.id, "ring", choice.weighted.ring, templateMap, layout);
        const coreRefBounds = gridBounds(choice.weighted.core, coreRegion.template);
        const ringRefBounds = gridBounds(choice.weighted.ring, ringRegion.template);
        const corePageBounds = clipped(coreRefBounds, page);
        const ringPageBounds = clipped(ringRefBounds, page);
        return {
            core: corePageBounds,
            outer: unionRect(corePageBounds, ringPageBounds),
            ring: [],
            coreSize: coreRegion.cells.length,
            ringSize: ringRegion.cells.length,
            weighted: { core: coreRegion, ring: ringRegion, corePageBounds, ringPageBounds },
        };
    }
    const outer = expand(choice.core, choice.border);
    const coreSize = area(choice.core);
    return {
        core: clipped(choice.core, page),
        outer: clipped(outer, page),
        ring: bandParts(choice.core, outer)
            .map(part => clipped(part, page))
            .filter(part => area(part) > 0),
        coreSize,
        ringSize: area(outer) - coreSize,
    };
}
export function geometry(layout, page) {
    const windows = layout.questions.map(question => question.choices.map(choice => windowFor(choice, page, layout)));
    const flat = windows.flat();
    const hasWeighted = flat.some(window => window.weighted !== undefined);
    let weightedCellVisits = 0;
    let rectWindowCount = 0;
    let sparseVisits = 0;
    let integralWindowTerms = 0;
    for (const window of flat) {
        if (window.weighted) {
            const cells = window.weighted.core.cells.length + window.weighted.ring.cells.length;
            weightedCellVisits += cells;
            sparseVisits += cells;
            integralWindowTerms += cells;
        }
        else {
            rectWindowCount++;
            sparseVisits += area(window.outer);
            integralWindowTerms += 8;
        }
    }
    const tableBytes = (page.width + 1) * (page.height + 1) * 12;
    const qCacheBytes = hasWeighted ? page.width * page.height * 4 : 0;
    return {
        windows,
        sparseVisits,
        integralVisits: page.width * page.height + integralWindowTerms,
        integralBytes: tableBytes + qCacheBytes,
        hasWeighted,
        weightedCellVisits,
        rectWindowCount,
    };
}
