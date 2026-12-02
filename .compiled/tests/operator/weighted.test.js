import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_BUDGET, planPages, runPage, } from "../../src/operator/execute.js";
import { readLayout, readPage } from "../../src/operator/layout.js";
import { buildQCache, coverageMeets, exactChoiceScore, reduceRegion, resolveRegion, } from "../../src/operator/weights.js";
import { buildQuestionTrace } from "../../src/operator/trace.js";
import { analyzeTemplateImpact } from "../../src/operator/impact.js";
import { evaluateDeviceConditions } from "../../src/operator/devices.js";
import { weightedLayout, weightedPage, independentWeightedReference } from "../weighted-scenarios.js";
function evaluate(l, p, kernel = "sparse", bytes = DEFAULT_BUDGET.scratchBytes, visits = DEFAULT_BUDGET.visits) {
    const [plan] = planPages(l, [p], kernel, { scratchBytes: bytes, visits });
    return runPage(l, plan);
}
test("加权版式登记：模板引用、平移边界与正权重足迹互斥校验", () => {
    const l = weightedLayout();
    assert.equal(l.templates.length, 2);
    assert.equal(l.questions[0].choices[0].weighted?.core.template, "core-cross");
    assert.equal(l.questions[0].choices[0].border, 0);
    // 背景模板的非零外框压到其他选项核心的非零像素时拒绝。
    const bad = weightedLayout();
    bad.questions[0].choices[1].weighted.ring.x = 15;
    bad.questions[0].choices[1].weighted.ring.y = 3;
    assert.throws(() => readLayout(bad), /当成背景/);
    // 模板平移网格超出参考画布拒绝。
    const outside = weightedLayout();
    outside.questions[0].choices[0].weighted.ring.x = 18;
    assert.throws(() => readLayout(outside), /超出参考画布/);
    // 权重必须是 0..65535 的整数。
    const badWeight = weightedLayout();
    badWeight.templates[0].weights[4] = 70000;
    assert.throws(() => readLayout(badWeight), /65535/);
    // 未登记的模板标识拒绝。
    const missing = weightedLayout();
    missing.questions[0].choices[0].weighted.core.template = "ghost";
    assert.throws(() => readLayout(missing), /未登记的权重模板/);
});
test("加权判读与独立 BigInt 逐像素参照一致，三条路径证据逐项相同", () => {
    const l = weightedLayout();
    const p = weightedPage(l, "w-clean", { marks: ["A", "C"] });
    const direct = evaluate(l, p, "sparse");
    const integral = evaluate(l, p, "integral");
    const striped = evaluate(l, p, "striped");
    const automatic = evaluate(l, p, "auto");
    assert.deepEqual(direct.questions.map(q => [q.id, q.kind, q.marks]), [
        ["q1", "marked", ["A"]],
        ["q2", "marked", ["C"]],
    ]);
    assert.deepEqual(integral.questions, direct.questions);
    assert.deepEqual(striped.questions, direct.questions);
    assert.deepEqual(automatic.questions, direct.questions);
    assert.ok(["sparse", "integral", "striped"].includes(automatic.kernel));
    for (const [questionId, choiceId] of [["q1", "A"], ["q2", "C"]]) {
        const row = direct.questions.find(q => q.id === questionId);
        const choice = row.choices.find(c => c.id === choiceId);
        const ref = independentWeightedReference(l, p, questionId, choiceId);
        assert.ok(choice.weighted);
        assert.equal(choice.weighted.core.effectiveWeight, ref.core.weight.toString(10));
        assert.equal(choice.weighted.core.referenceWeight, ref.core.referenceWeight.toString(10));
        assert.equal(choice.weighted.core.mass, ref.core.mass.toString(10));
        assert.equal(choice.weighted.core.observedPixels, ref.core.pixels);
        assert.equal(choice.weighted.ring.effectiveWeight, ref.ring.weight.toString(10));
        assert.equal(choice.weighted.ring.mass, ref.ring.mass.toString(10));
        // 分数在合理区间且与精确均值一致。
        assert.ok(choice.score !== null && choice.score > 0.9);
    }
    // 共享模板被四个实例平移复用，各自分母都是模板参考权重和。
    const a = direct.questions[0].choices[0].weighted;
    const b = direct.questions[0].choices[1].weighted;
    assert.equal(a.ring.referenceWeight, "48");
    assert.equal(b.ring.referenceWeight, "48");
    assert.equal(a.core.referenceWeight, "8");
});
test("裁剪与显式掩码只改变有效权重，参考分母不缩小，覆盖不足进复核", () => {
    const l = weightedLayout();
    // A 核心整体缺测：有效权重为 0，分母仍为 8。
    const masked = weightedPage(l, "w-masked", { marks: ["A"], masks: ["A"] });
    const result = evaluate(l, masked, "sparse");
    const a = result.questions[0].choices[0];
    assert.equal(a.weighted.core.effectiveWeight, "0");
    assert.equal(a.weighted.core.referenceWeight, "8");
    assert.equal(a.weighted.core.mass, "0");
    assert.equal(a.score, null);
    assert.deepEqual(result.questions[0].reasons, ["coverage"]);
    assert.equal(result.questions[0].kind, "review");
    assert.deepEqual(evaluate(l, masked, "integral").questions, result.questions);
    assert.deepEqual(evaluate(l, masked, "striped").questions, result.questions);
    // 平移 -3 后 A 的背景外框左列落到页外；分母不变，有效权重下降。
    const shifted = weightedPage(l, "w-shift", { dx: -3, dy: 0, marks: ["A"] });
    const shiftedResult = evaluate(l, shifted, "sparse");
    const aShift = shiftedResult.questions[0].choices[0].weighted;
    // ring-frame 左边界列 7 个权重为 2 的单元格中，rx=1 的一列映射到 px=-2 越界。
    assert.equal(aShift.ring.referenceWeight, "48");
    assert.ok(BigInt(aShift.ring.effectiveWeight) < 48n);
    const ref = independentWeightedReference(l, shifted, "q1", "A");
    assert.equal(aShift.ring.effectiveWeight, ref.ring.weight.toString(10));
    assert.deepEqual(evaluate(l, shifted, "striped", 2048).questions, shiftedResult.questions);
});
test("大权重×概率质量超过安全整数时 BigInt 精确，阈值相等不翻转", () => {
    const maxWeight = 65535n;
    const cells = 262_144;
    const referenceWeight = maxWeight * BigInt(cells);
    const q = 550000000n;
    const core = {
        pixels: cells,
        effectiveWeight: referenceWeight,
        referenceWeight,
        mass: referenceWeight * q,
    };
    const ring = {
        pixels: cells,
        effectiveWeight: referenceWeight,
        referenceWeight,
        mass: 0n,
    };
    assert.ok(core.mass > BigInt(Number.MAX_SAFE_INTEGER));
    const score = exactChoiceScore(core, ring);
    assert.equal(score, 0.55);
    assert.equal(coverageMeets(referenceWeight, referenceWeight, 0.55), true);
    assert.equal(coverageMeets(1n, 2n, 0.5), true);
    assert.equal(coverageMeets(1n, 3n, 0.5), false);
    assert.equal(coverageMeets(3n, 4n, 0.75), true);
    assert.equal(coverageMeets(1n, 4n, 0.25), true);
    // 真实大模板经 reduceRegion 与 qCache 两条路径得到相同精确质量。
    const def = {
        id: "big", revision: 1, width: 512, height: 512,
        weights: new Array(cells).fill(65535),
    };
    const region = resolveRegion("A", "core", { template: "big", x: 0, y: 0 }, new Map([["big", def]]));
    const page = readPage({
        id: "big-page", width: 512, height: 512, dx: 0, dy: 0,
        logits: new Array(cells).fill(6),
    }, "big-page");
    const sparsePool = reduceRegion(page, region);
    const cachedPool = reduceRegion(page, region, { qCache: buildQCache(page) });
    assert.equal(sparsePool.mass, cachedPool.mass);
    const expectedQ = Math.round(1_000_000_000 / (1 + Math.exp(-6)));
    assert.equal(sparsePool.mass, referenceWeight * BigInt(expectedQ));
});
test("像素补丁可只改一部分权重，且实例补丁不影响共用模板的其他实例", () => {
    const l = weightedLayout();
    // 给 A 的核心十字中心单元格（网格索引 4，权重 4）在本实例改为 0。
    l.questions[0].choices[0].weighted.core.overrides = [{ x: 1, y: 1, weight: 0 }];
    const p = weightedPage(l, "patch", { marks: ["A"] });
    const result = evaluate(l, p, "sparse");
    const a = result.questions[0].choices[0].weighted;
    assert.equal(a.core.referenceWeight, "4"); // 8 - 4
    assert.equal(a.core.nonzeroCells, 4);
    // B 仍使用未打补丁的模板，分母为 8。
    const b = result.questions[0].choices[1].weighted;
    assert.equal(b.core.referenceWeight, "8");
    // 三条路径一致。
    assert.deepEqual(evaluate(l, p, "integral").questions, result.questions);
    assert.deepEqual(evaluate(l, p, "striped", 4096).questions, result.questions);
});
test("取证反查区分有意零权重与缺测，并解释重叠像素的多窗口贡献", () => {
    const l = weightedLayout();
    const p = weightedPage(l, "trace", { dx: -3, dy: 0, nullRefs: [{ x: 5, y: 4 }] });
    const run = evaluate(l, p, "sparse");
    const recorded = run.questions[0];
    const trace = buildQuestionTrace(l, p, "q1", recorded);
    assert.equal(trace.consistent, true);
    assert.match(trace.recordedDigest ?? "", /^[0-9a-f]{64}$/);
    const zeroReasons = trace.intentionalZeros.filter(z => z.choiceId === "A");
    assert.ok(zeroReasons.some(z => z.reason === "template_zero" && z.templateId === "core-cross"));
    assert.ok(zeroReasons.length > 10);
    const missing = trace.missing.filter(m => m.choiceId === "A");
    assert.ok(missing.some(m => m.reason === "null"));
    assert.ok(missing.some(m => m.reason === "outside"));
    // 每个观测单元格都有精确贡献，且像素分组的贡献质量之和与区域质量一致。
    const aCore = trace.regions.find(r => r.choiceId === "A" && r.region === "core");
    const summed = aCore.cells.filter(c => c.status === "observed").reduce((acc, c) => acc + BigInt(c.contribution), 0n);
    assert.equal(summed.toString(10), aCore.mass);
    // 同题两个选项的背景模板交叠时，同一物理像素列出两个窗口的各自贡献。
    const overlap = readLayout({
        id: "overlap", revision: 1, width: 14, height: 10, maxShift: 0,
        rule: { minCoverage: 0.5, clearBelow: 0.2, markAbove: 0.55, singleMargin: 0.4 },
        templates: [
            { id: "core1", revision: 1, width: 1, height: 1, weights: [4] },
            { id: "ring3", revision: 1, width: 3, height: 3, weights: [1, 1, 1, 1, 1, 1, 1, 1, 1] },
        ],
        questions: [{
                id: "q", maxMarks: 1,
                choices: [
                    { id: "A", weighted: { core: { template: "core1", x: 2, y: 3 }, ring: { template: "ring3", x: 4, y: 2 } } },
                    { id: "B", weighted: { core: { template: "core1", x: 11, y: 3 }, ring: { template: "ring3", x: 6, y: 2 } } },
                ],
            }],
    });
    const op = weightedPage(overlap, "overlap-page", { marks: ["A"] });
    const ot = buildQuestionTrace(overlap, op, "q");
    const shared = ot.pixels.find(pixel => pixel.x === 6 && pixel.y === 3);
    assert.ok(shared, "交叠像素应在取证分组中出现");
    assert.equal(shared.contributions.length, 2);
    assert.deepEqual(shared.contributions.map(c => [c.choiceId, c.region]).sort(), [["A", "ring"], ["B", "ring"]]);
    assert.ok(ot.overlappingPixels.some(item => item.x === 6 && item.y === 3 && item.windowCount === 2));
});
test("模板小段更正的影响核对覆盖全部平移实例，并区分裁剪/掩码导致的未变化窗口", () => {
    const l = weightedLayout();
    const current = l.templates[1]; // ring-frame
    const candidate = {
        ...current,
        weights: [...current.weights],
    };
    candidate.weights[0] = 3; // 左上角权重 2 -> 3，只改一小段
    const clean = weightedPage(l, "impact-clean");
    const shifted = weightedPage(l, "impact-shift", { dx: -3, dy: 0 });
    // B 实例的改动单元格参考坐标 (13,0) 被显式掩码。
    const masked = weightedPage(l, "impact-masked", { nullRefs: [{ x: 13, y: 0 }] });
    const report = analyzeTemplateImpact({
        layouts: [l], current, candidate, pages: [clean, shifted, masked],
        budget: { scratchBytes: DEFAULT_BUDGET.scratchBytes, visits: DEFAULT_BUDGET.visits },
    });
    assert.equal(report.changedCells.length, 1);
    assert.equal(report.instanceCount, 4); // A/B/C/D 四个背景平移实例
    assert.equal(report.theoreticalWindowCount, 4);
    // 干净页上四个实例的该单元格都可观测，归约证据全部变化。
    const cleanResults = report.instances.flatMap(i => i.pageResults.filter(r => r.pageId === "impact-clean"));
    assert.equal(cleanResults.length, 4);
    assert.ok(cleanResults.every(r => r.changed));
    // 平移页上 A(origin x=1) 与 C(origin x=1) 的改动单元格映射到页外。
    const aShift = report.instances.find(i => i.choiceId === "A").pageResults.find(r => r.pageId === "impact-shift");
    const cShift = report.instances.find(i => i.choiceId === "C").pageResults.find(r => r.pageId === "impact-shift");
    const bShift = report.instances.find(i => i.choiceId === "B").pageResults.find(r => r.pageId === "impact-shift");
    assert.equal(aShift.changed, false);
    assert.deepEqual(aShift.unchangedReasons, ["clipped"]);
    assert.equal(cShift.changed, false);
    assert.deepEqual(cShift.unchangedReasons, ["clipped"]);
    assert.equal(bShift.changed, true);
    // 掩码页上 B 的改动单元格缺测，归约未变化且原因是 masked。
    const bMasked = report.instances.find(i => i.choiceId === "B").pageResults.find(r => r.pageId === "impact-masked");
    assert.equal(bMasked.changed, false);
    assert.deepEqual(bMasked.unchangedReasons, ["masked"]);
    // 题目级判读证据摘要发生变化（即使种类不变）。
    assert.ok(report.questionEffects.some(effect => effect.changed && effect.page === "impact-clean"));
    assert.ok(report.workUnits > 0);
    assert.equal(report.withinBudget, true);
    // 影响核对同样受整批工作量预算约束。
    assert.throws(() => analyzeTemplateImpact({
        layouts: [l], current, candidate, pages: [clean],
        budget: { scratchBytes: 0, visits: 10 },
    }), /超过批次预算/);
});
test("两类设备在同一批页面上得到不同的内核可执行条件", () => {
    const l = weightedLayout();
    const pages = [weightedPage(l, "device-sparse"), weightedPage(l, "device-dense-ish", { marks: ["B", "D"] })];
    const devices = evaluateDeviceConditions(l, pages, [
        { id: "low-memory", scratchBytes: 512, visits: 1000 },
        { id: "high-memory", scratchBytes: 8 * 1024 * 1024, visits: 4_000_000 },
    ]);
    const low = devices.find(d => d.id === "low-memory");
    const high = devices.find(d => d.id === "high-memory");
    const lowSparse = low.kernels.find(k => k.requested === "sparse");
    const lowIntegral = low.kernels.find(k => k.requested === "integral");
    const highIntegral = high.kernels.find(k => k.requested === "integral");
    assert.equal(lowSparse.available, true);
    assert.equal(lowIntegral.available, false);
    assert.match(lowIntegral.reason ?? "", /预算/);
    assert.equal(highIntegral.available, true);
    assert.ok(highIntegral.totalWorkUnits > 0);
    const lowAuto = low.kernels.find(k => k.requested === "auto");
    assert.equal(lowAuto.available, true);
    assert.deepEqual(lowAuto.pages.map(p => p.kernel), ["sparse", "sparse"]);
});
test("显式 striped 在极小临时预算下被预算拒绝，auto 仍可接纳稀疏路径", () => {
    const l = weightedLayout();
    const p = weightedPage(l, "tiny-budget");
    assert.throws(() => evaluate(l, p, "striped", 64), /超过批次预算/);
    const auto = evaluate(l, p, "auto", 64);
    assert.equal(auto.kernel, "sparse");
});
test("等价报文别名与统一门面可用，规范化后判读与标准形态一致", async () => {
    const canonical = weightedLayout();
    const page = weightedPage(canonical, "alias-page", { marks: ["A"] });
    const canonicalResult = evaluate(canonical, page, "sparse");
    // 使用别名键：weightTemplates、coreTemplate/ringTemplate、templateId、patches、w。
    const aliasRaw = {
        id: "wdesk", revision: 1, width: 24, height: 16, maxShift: 3,
        rule: { minCoverage: 0.5, clearBelow: 0.2, markAbove: 0.55, singleMargin: 0.4 },
        weightTemplates: [
            { id: "core-cross", revision: 1, width: 3, height: 3, weights: [0, 1, 0, 1, 4, 1, 0, 1, 0] },
            {
                id: "ring-frame", revision: 1, width: 7, height: 7,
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
                id: "q1", maxMarks: 1,
                choices: [
                    {
                        id: "A",
                        coreTemplate: { templateId: "core-cross", x: 4, y: 3, patches: [] },
                        ringTemplate: { templateId: "ring-frame", x: 1, y: 0 },
                    },
                    {
                        id: "B",
                        coreTemplate: { templateId: "core-cross", x: 16, y: 3 },
                        ringTemplate: { templateId: "ring-frame", x: 13, y: 0 },
                    },
                ],
            },
            {
                id: "q2", maxMarks: 2,
                choices: [
                    {
                        id: "C",
                        coreTemplate: { templateId: "core-cross", x: 4, y: 9 },
                        ringTemplate: { templateId: "ring-frame", x: 1, y: 6 },
                    },
                    {
                        id: "D",
                        coreTemplate: { templateId: "core-cross", x: 16, y: 9 },
                        ringTemplate: { templateId: "ring-frame", x: 13, y: 6 },
                    },
                ],
            },
        ],
    };
    const aliasLayout = readLayout(aliasRaw);
    assert.deepEqual(evaluate(aliasLayout, page, "sparse").questions, canonicalResult.questions);
    // 统一门面导出关键能力。
    const facade = await import("../../src/operator/weighted.js");
    assert.equal(typeof facade.buildQuestionTrace, "function");
    assert.equal(typeof facade.traceQuestion, "function");
    assert.equal(typeof facade.analyzeTemplateImpact, "function");
    assert.equal(typeof facade.analyzeTemplateChange, "function");
    assert.equal(typeof facade.exactChoiceScore, "function");
    assert.equal(typeof facade.evaluateDeviceConditions, "function");
    assert.equal(facade.traceQuestion, facade.buildQuestionTrace);
    assert.equal(facade.analyzeTemplateChange, facade.analyzeTemplateImpact);
});
