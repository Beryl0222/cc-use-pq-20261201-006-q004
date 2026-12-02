import { readLayout } from "../src/operator/layout.js";
import { resolveRegion } from "../src/operator/weights.js";
export function weightedRef(l) {
    return { id: l.id, revision: l.revision };
}
/** 与三组分真值契约一致的加权校验集：clean/offset/masked 各一页，覆盖三种真值类别。 */
export function weightedSuite(l, suiteId) {
    const clean = weightedPage(l, "w-clean", { marks: ["A", "C", "D"] });
    const offset = weightedPage(l, "w-offset", { dx: -1, dy: 1, marks: ["D"] });
    const masked = weightedPage(l, "w-masked", { masks: ["B"] });
    const input = [
        ["clean", clean, [
                { question: "q1", kind: "marked", marks: ["A"] },
                { question: "q2", kind: "marked", marks: ["C", "D"] },
            ]],
        ["offset", offset, [
                { question: "q1", kind: "blank", marks: [] },
                { question: "q2", kind: "marked", marks: ["D"] },
            ]],
        ["masked", masked, [
                { question: "q1", kind: "review", marks: [] },
                { question: "q2", kind: "blank", marks: [] },
            ]],
    ];
    return {
        id: suiteId,
        layout: weightedRef(l),
        samples: input.map(([group, page, labels]) => ({ group, page, labels })),
    };
}
/**
 * 合成异形答题格版式：十字形核心权重模板 + 七乘七边框背景模板。
 * q1 的 A/B 与 q2 的 C/D 共用同一对模板并平移到不同位置；
 * 上下两排的背景边框在 y=6 / y=12 处交叠，用于重叠贡献核对。
 */
export function weightedLayout(revision = 1) {
    const raw = {
        id: "wdesk",
        revision,
        width: 24,
        height: 16,
        maxShift: 3,
        rule: { minCoverage: 0.5, clearBelow: 0.2, markAbove: 0.55, singleMargin: 0.4 },
        templates: [
            {
                id: "core-cross",
                revision: 1,
                width: 3,
                height: 3,
                weights: [0, 1, 0, 1, 4, 1, 0, 1, 0],
            },
            {
                id: "ring-frame",
                revision: 1,
                width: 7,
                height: 7,
                // 外框权重 2，内部零权重（有意留白的空角）。
                weights: [
                    2, 2, 2, 2, 2, 2, 2,
                    2, 0, 0, 0, 0, 0, 2,
                    2, 0, 0, 0, 0, 0, 2,
                    2, 0, 0, 0, 0, 0, 2,
                    2, 0, 0, 0, 0, 0, 2,
                    2, 0, 0, 0, 0, 0, 2,
                    2, 2, 2, 2, 2, 2, 2,
                ],
            },
        ],
        questions: [
            {
                id: "q1",
                maxMarks: 1,
                choices: [
                    {
                        id: "A",
                        weighted: {
                            core: { template: "core-cross", x: 4, y: 3 },
                            ring: { template: "ring-frame", x: 1, y: 0 },
                        },
                    },
                    {
                        id: "B",
                        weighted: {
                            core: { template: "core-cross", x: 16, y: 3 },
                            ring: { template: "ring-frame", x: 13, y: 0 },
                        },
                    },
                ],
            },
            {
                id: "q2",
                maxMarks: 2,
                choices: [
                    {
                        id: "C",
                        weighted: {
                            core: { template: "core-cross", x: 4, y: 9 },
                            ring: { template: "ring-frame", x: 1, y: 6 },
                        },
                    },
                    {
                        id: "D",
                        weighted: {
                            core: { template: "core-cross", x: 16, y: 9 },
                            ring: { template: "ring-frame", x: 13, y: 6 },
                        },
                    },
                ],
            },
        ],
    };
    return readLayout(raw);
}
export function weightedPage(l, pageId, options = {}) {
    const { dx = 0, dy = 0, width = l.width, height = l.height, background = -6, marks = [], masks = [], nullRefs = [], paintRefs = [], } = options;
    const logits = Array(width * height).fill(background);
    const templateMap = new Map(l.templates.map(template => [template.id, template]));
    const inBounds = (x, y) => x >= 0 && x < width && y >= 0 && y < height;
    for (const question of l.questions) {
        for (const choice of question.choices) {
            if (!choice.weighted) {
                continue;
            }
            for (const kind of ["core", "ring"]) {
                const region = resolveRegion(choice.id, kind, choice.weighted[kind], templateMap, l);
                for (const cell of region.cells) {
                    const x = cell.rx + dx;
                    const y = cell.ry + dy;
                    if (!inBounds(x, y)) {
                        continue;
                    }
                    const index = y * width + x;
                    if (masks.includes(choice.id) && kind === "core") {
                        logits[index] = null;
                    }
                    else if (marks.includes(choice.id) && kind === "core") {
                        logits[index] = 6;
                    }
                }
            }
        }
    }
    for (const ref of nullRefs) {
        const x = ref.x + dx;
        const y = ref.y + dy;
        if (inBounds(x, y)) {
            logits[y * width + x] = null;
        }
    }
    for (const ref of paintRefs) {
        const x = ref.x + dx;
        const y = ref.y + dy;
        if (inBounds(x, y)) {
            logits[y * width + x] = ref.logit;
        }
    }
    return { id: pageId, width, height, dx, dy, logits };
}
/** 独立逐像素 + BigInt 参照：返回某选项核心/背景的精确权重与质量。 */
export function independentWeightedReference(l, p, questionId, choiceId) {
    const question = l.questions.find(q => q.id === questionId);
    const choice = question.choices.find(c => c.id === choiceId);
    const templateMap = new Map(l.templates.map(template => [template.id, template]));
    const reduce = (kind) => {
        const region = resolveRegion(choice.id, kind, choice.weighted[kind], templateMap, l);
        let weight = 0n;
        let mass = 0n;
        let pixels = 0;
        for (const cell of region.cells) {
            const px = cell.rx + p.dx;
            const py = cell.ry + p.dy;
            if (px < 0 || px >= p.width || py < 0 || py >= p.height) {
                continue;
            }
            const logit = p.logits[py * p.width + px];
            if (logit === null) {
                continue;
            }
            const q = Math.round(1_000_000_000 / (1 + Math.exp(-logit)));
            weight += BigInt(cell.weight);
            mass += BigInt(cell.weight) * BigInt(q);
            pixels++;
        }
        return { weight, mass, pixels, referenceWeight: region.referenceWeight };
    };
    return { core: reduce("core"), ring: reduce("ring") };
}
