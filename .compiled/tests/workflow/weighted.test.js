import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workbench } from "../../src/workbench/workbench.js";
import { weightedLayout, weightedPage, weightedSuite, weightedRef, independentWeightedReference } from "../weighted-scenarios.js";
function directory(t) {
    const dir = mkdtempSync(join(tmpdir(), "mark-weighted-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}
const DEVICES = [
    { id: "low-memory", scratchBytes: 512, visits: 1000 },
    { id: "high-memory", scratchBytes: 8 * 1024 * 1024, visits: 4_000_000 },
];
test("加权版式走完登记、三群校验、双设备条件、发布与在线批次，精确证据随批次存档", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    const l = weightedLayout();
    assert.equal(w.registerLayout(l).replay, false);
    const suite = weightedSuite(l, "w-suite");
    const summary = w.registerSuite(suite).data;
    assert.deepEqual(summary.counts, { clean: 1, offset: 1, masked: 1 });
    const report = w.verify({ suite: "w-suite", kernel: "auto", devices: DEVICES }).data;
    assert.equal(report.passed, true, JSON.stringify(report.blockers));
    assert.equal(report.templates.length, 2);
    assert.deepEqual(report.templates.map(entry => entry.templateId).sort(), ["core-cross", "ring-frame"]);
    assert.equal(report.devices.length, 2);
    const lowIntegral = report.devices.find(d => d.id === "low-memory").kernels.find(k => k.requested === "integral");
    assert.equal(lowIntegral.available, false);
    const highAuto = report.devices.find(d => d.id === "high-memory").kernels.find(k => k.requested === "auto");
    assert.equal(highAuto.available, true);
    const release = w.publish({ layout: weightedRef(l), generation: 0, certificate: report.certificate });
    assert.equal(release.data.generation, 1);
    const livePage = weightedPage(l, "w-live", { marks: ["A", "D"] });
    const source = { id: "w-run", mode: "live", layout: l.id, pages: [livePage] };
    const submitted = w.submit(source);
    assert.equal(submitted.data.generation, 1);
    assert.deepEqual(submitted.data.outcomes, { marked: 2, blank: 0, review: 0 });
    const page = w.page("w-run", "w-live");
    const q1A = page.questions[0].choices[0];
    assert.ok(q1A.weighted);
    const ref = independentWeightedReference(l, livePage, "q1", "A");
    assert.equal(q1A.weighted.core.mass, ref.core.mass.toString(10));
    assert.equal(q1A.weighted.ring.mass, ref.ring.mass.toString(10));
    assert.match(q1A.weighted.core.mass, /^\d+$/);
    // 取证反查：用原始图回查已判批次，证据一致并给出零权重/缺测分类。
    const trace = w.trace({ run: "w-run", page: "w-live", question: "q1", image: livePage });
    assert.equal(trace.consistent, true);
    assert.ok(trace.intentionalZeros.length > 0);
    assert.ok(Array.isArray(trace.pixels) && trace.pixels.length > 0);
    // 重启后账本恢复，加权证据与发布代仍可查询、复算一致。
    const restored = new Workbench(dir);
    const replaySubmit = restored.submit(source);
    assert.equal(replaySubmit.replay, true);
    assert.deepEqual(replaySubmit.data, submitted.data);
    const replay = restored.replay(source);
    assert.equal(replay.matches, true);
    assert.equal(restored.page("w-run", "w-live").questions[0].choices[0].weighted.core.referenceWeight, "8");
});
test("模板登记不可同修订改内容；改权重的新模板版本不得借给旧资格，旧批次按旧权重解释", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    const l1 = weightedLayout(1);
    const ringWeights = l1.templates[1].weights;
    const t1 = w.registerTemplate({ id: "ring-frame", revision: 1, width: 7, height: 7, weights: ringWeights });
    assert.equal(t1.replay, false);
    assert.equal(w.template("ring-frame", 1).fingerprint, t1.data.fingerprint);
    assert.equal(w.listTemplates().length, 1);
    // 同标识同修订但权重不同 -> 冲突。
    const tampered = [...ringWeights];
    tampered[0] = 9;
    assert.throws(() => w.registerTemplate({ id: "ring-frame", revision: 1, width: 7, height: 7, weights: tampered }), /内容不同/);
    // 版式以引用方式使用已登记模板（核心模板仍内联）；registerLayout 解析为自包含定义。
    const rawRefLayout = {
        ...JSON.parse(JSON.stringify(l1)),
        templates: [JSON.parse(JSON.stringify(l1.templates[0])), { id: "ring-frame", revision: 1 }],
    };
    assert.equal(w.registerLayout(rawRefLayout).replay, false);
    const stored1 = w.layout("wdesk", 1);
    assert.equal(stored1.templates.find(t => t.id === "ring-frame").weights[0], 2);
    const suite1 = weightedSuite(stored1, "w-suite-v1");
    w.registerSuite(suite1);
    const cert1 = w.verify({ suite: "w-suite-v1", kernel: "sparse" }).data.certificate;
    w.publish({ layout: { id: "wdesk", revision: 1 }, generation: 0, certificate: cert1 });
    // 旧发布代下产生的归档批次必须固定解释为修订 1 的权重。
    const oldPage = weightedPage(stored1, "old-run-page", { marks: ["A"] });
    w.submit({ id: "archived", mode: "live", layout: "wdesk", pages: [oldPage] });
    const archived = w.page("archived", "old-run-page");
    assert.equal(archived.questions[0].choices[0].weighted.ring.referenceWeight, "48");
    // 发现一小段权重画错：登记模板修订 2（内部零权格 (3,3) 改为 5）与版式修订 2。
    const corrected = [...ringWeights];
    corrected[3 * 7 + 3] = 5;
    const t2 = w.registerTemplate({ id: "ring-frame", revision: 2, width: 7, height: 7, weights: corrected });
    assert.equal(t2.replay, false);
    const l2 = weightedLayout(2);
    const layout2Raw = {
        ...JSON.parse(JSON.stringify(l2)),
        templates: [JSON.parse(JSON.stringify(l2.templates[0])), { id: "ring-frame", revision: 2 }],
    };
    w.registerLayout(layout2Raw);
    const stored2 = w.layout("wdesk", 2);
    assert.equal(stored2.templates.find(t => t.id === "ring-frame").weights[24], 5);
    const suite2 = weightedSuite(stored2, "w-suite-v2");
    w.registerSuite(suite2);
    const report2 = w.verify({ suite: "w-suite-v2", kernel: "auto" }).data;
    assert.equal(report2.passed, true, JSON.stringify(report2.blockers));
    const cert2 = report2.certificate;
    assert.notEqual(cert1, cert2);
    assert.equal(report2.templates.find(e => e.templateId === "ring-frame").revision, 2);
    // 旧证明不能用于新版式修订，即使模板标识/前缀相同。
    assert.throws(() => w.publish({ layout: { id: "wdesk", revision: 2 }, generation: 1, certificate: cert1 }), /缺少匹配的通过证明/);
    // 新证明在代 1 上发布成功。
    const release2 = w.publish({ layout: { id: "wdesk", revision: 2 }, generation: 1, certificate: cert2 });
    assert.equal(release2.data.generation, 2);
    // 重启后归档批次仍按修订 1 的权重与证据解释。
    const restored = new Workbench(dir);
    const restoredPage = restored.page("archived", "old-run-page");
    assert.equal(restoredPage.questions[0].choices[0].weighted.ring.referenceWeight, "48");
    assert.equal(restored.run("archived").layout.revision, 1);
    assert.equal(restored.layout("wdesk", 2).templates.find(t => t.id === "ring-frame").revision, 2);
});
test("模板影响核对与主管独立标注范围在同一账本内闭环，范围不匹配拒绝发布", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    const l = weightedLayout();
    w.registerLayout(l);
    const suite = weightedSuite(l, "scope-suite");
    w.registerSuite(suite);
    const cert = w.verify({ suite: "scope-suite", kernel: "auto" }).data.certificate;
    // 影响核对：用补丁只改 ring-frame 左上角一格，并附两张原图（其中一张平移触发裁边）。
    const pageA = weightedPage(l, "impact-a");
    const pageB = weightedPage(l, "impact-b", { dx: -3, dy: 0 });
    const impact = w.templateImpact({
        current: l.templates[1],
        patch: [{ x: 0, y: 0, weight: 3 }],
        pages: [pageA, pageB],
    });
    assert.equal(impact.changedCells.length, 1);
    assert.equal(impact.instanceCount, 4);
    assert.ok(impact.instances.some((i) => i.choiceId === "A"
        && i.pageResults.some((r) => r.pageId === "impact-b" && r.changed === false && r.unchangedReasons.includes("clipped"))));
    assert.ok(impact.questionEffects.some((e) => e.changed));
    // 主管用独立标注（与校验集不同的页面）确认范围。
    const annotationPage = weightedPage(l, "supervisor-page", { marks: ["A", "C"] });
    const scope = w.registerScope({
        id: "scope-wdesk-1",
        supervisor: "supervisor-beryl",
        layout: weightedRef(l),
        certificate: cert,
        kernel: "auto",
        annotations: [{
                page: annotationPage,
                labels: [
                    { question: "q1", kind: "marked", marks: ["A"] },
                    { question: "q2", kind: "marked", marks: ["C"] },
                ],
            }],
    });
    assert.equal(scope.replay, false);
    assert.equal(scope.data.approved, true);
    assert.equal(scope.data.annotationCheck.labelMismatches, 0);
    assert.equal(scope.data.templateFingerprints.length, 2);
    assert.equal(w.scope("scope-wdesk-1").id, "scope-wdesk-1");
    assert.equal(w.listScopes().length, 1);
    // 标注与算子不一致时范围不批准，但仍留痕。
    const badPage = weightedPage(l, "supervisor-bad", { marks: ["A"] });
    const badScope = w.registerScope({
        id: "scope-bad",
        supervisor: "supervisor-beryl",
        layout: weightedRef(l),
        certificate: cert,
        annotations: [{
                page: badPage,
                labels: [
                    { question: "q1", kind: "marked", marks: ["A"] },
                    { question: "q2", kind: "marked", marks: ["D"] }, // 实际 q2 空白
                ],
            }],
    });
    assert.equal(badScope.data.approved, false);
    assert.ok(badScope.data.annotationCheck.blockers.some((b) => b.startsWith("label_mismatch")));
    // 带合格范围的发布成功。
    const released = w.publish({
        layout: weightedRef(l), generation: 0, certificate: cert, scope: "scope-wdesk-1",
    });
    assert.equal(released.data.generation, 1);
    // 引用未批准范围在当前代发布被拒绝。
    assert.throws(() => w.publish({
        layout: weightedRef(l), generation: 1, certificate: cert, scope: "scope-bad",
    }), /投产范围与发布的版式或加权证据不匹配/);
    // 重启后范围记录仍在。
    const restored = new Workbench(dir);
    assert.equal(restored.scope("scope-wdesk-1").supervisor, "supervisor-beryl");
    assert.equal(restored.listScopes().length, 2);
});
test("profile 同时返回既有路径行与双设备条件", t => {
    const dir = directory(t);
    const w = new Workbench(dir);
    const l = weightedLayout();
    w.registerLayout(l);
    const pages = [weightedPage(l, "profile-1"), weightedPage(l, "profile-2", { marks: ["B"] })];
    const result = w.profile({ layout: weightedRef(l), pages, devices: DEVICES });
    assert.equal(result.rows.length, 4);
    assert.equal(result.devices.length, 2);
    assert.equal(result.devices[0].kernels.length, 4);
    assert.match(result.layout.fingerprint, /^[0-9a-f]{64}$/);
});
