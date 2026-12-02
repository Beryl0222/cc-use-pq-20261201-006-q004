import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { launch } from "../service.js";
import { request } from "../scenarios.js";
import { weightedLayout, weightedPage, weightedSuite, weightedRef } from "../weighted-scenarios.js";
test("HTTP 入口提供加权模板、取证、影响核对、设备画像与主管范围", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mark-weighted-http-"));
    t.after(async () => { await rm(dir, { recursive: true, force: true }); });
    const server = await launch(dir);
    t.after(server.close);
    const { origin } = server;
    const l = weightedLayout();
    const layoutResponse = await request(origin, "/layouts", l);
    assert.equal(layoutResponse.status, 201);
    const suite = weightedSuite(l, "wh-suite");
    assert.equal((await request(origin, "/suites", suite)).status, 201);
    const qualification = await request(origin, "/qualifications", {
        suite: "wh-suite",
        kernel: "auto",
        devices: [
            { id: "low", scratchBytes: 512, visits: 1000 },
            { id: "high", scratchBytes: 8 * 1024 * 1024, visits: 4_000_000 },
        ],
    });
    assert.equal(qualification.status, 201);
    assert.equal(qualification.value.data.passed, true, JSON.stringify(qualification.value.data.blockers));
    assert.equal(qualification.value.data.templates.length, 2);
    assert.equal(qualification.value.data.devices.length, 2);
    const certificate = qualification.value.data.certificate;
    // 独立模板登记与查询。
    const templateRecord = {
        id: "ring-http", revision: 1, width: 7, height: 7, weights: l.templates[1].weights,
    };
    const registeredTemplate = await request(origin, "/templates", templateRecord);
    assert.equal(registeredTemplate.status, 201);
    const fetchedTemplate = await request(origin, "/templates/ring-http/1");
    assert.equal(fetchedTemplate.status, 200);
    assert.equal(fetchedTemplate.value.fingerprint, registeredTemplate.value.data.fingerprint);
    const templateList = await request(origin, "/templates");
    assert.ok(templateList.value.templates.some((item) => item.id === "ring-http"));
    // 预览批次（JSON）并查询加权证据。
    const page = weightedPage(l, "wh-page", { marks: ["A", "C"] });
    const runInput = {
        id: "wh-run", mode: "preview", layout: weightedRef(l), kernel: "auto", pages: [page],
    };
    const runResponse = await request(origin, "/runs", runInput);
    assert.equal(runResponse.status, 201);
    const pageResponse = await request(origin, "/runs/wh-run/pages/wh-page");
    assert.equal(pageResponse.status, 200);
    const evidence = pageResponse.value.questions[0].choices[0];
    assert.match(evidence.weighted.core.mass, /^\d+$/);
    assert.equal(evidence.weighted.core.referenceWeight, "8");
    // 反查取证（/v1/traces 与别名 /v1/forensics 等价）。
    const traceBody = { run: "wh-run", page: "wh-page", question: "q1", image: page };
    const trace = await request(origin, "/traces", traceBody);
    assert.equal(trace.status, 200);
    assert.equal(trace.value.consistent, true);
    assert.ok(trace.value.regions.length === 4);
    assert.ok(trace.value.intentionalZeros.length > 0);
    assert.ok(Array.isArray(trace.value.missing));
    const aliasTrace = await request(origin, "/forensics", { ...traceBody, question: "q2" });
    assert.equal(aliasTrace.status, 200);
    assert.equal(aliasTrace.value.questionId, "q2");
    // 模板影响核对（补丁形式 + 原图）。
    const impact = await request(origin, "/templates/impact", {
        current: l.templates[1],
        patch: [{ x: 0, y: 0, weight: 3 }],
        pages: [page],
    });
    assert.equal(impact.status, 200);
    assert.equal(impact.value.instanceCount, 4);
    assert.equal(impact.value.changedCells.length, 1);
    // 设备画像入口（/profiles 与 /device-profiles）。
    const profile = await request(origin, "/profiles", {
        layout: weightedRef(l), pages: [page], devices: [{ id: "dual", scratchBytes: 4_000_000, visits: 4_000_000 }],
    });
    assert.equal(profile.status, 200);
    assert.equal(profile.value.rows.length, 4);
    assert.equal(profile.value.devices[0].id, "dual");
    const deviceProfileAlias = await request(origin, "/device-profiles", { layout: weightedRef(l), pages: [page] });
    assert.equal(deviceProfileAlias.status, 200);
    // 主管独立标注 + 加权证明 → 投产范围。
    const scope = await request(origin, "/scopes", {
        id: "scope-http-1",
        supervisor: "supervisor-http",
        layout: weightedRef(l),
        certificate,
        kernel: "auto",
        annotations: [{
                page: weightedPage(l, "scope-page", { marks: ["A", "C", "D"] }),
                labels: [
                    { question: "q1", kind: "marked", marks: ["A"] },
                    { question: "q2", kind: "marked", marks: ["C", "D"] },
                ],
            }],
    });
    assert.equal(scope.status, 201);
    assert.equal(scope.value.data.approved, true, JSON.stringify(scope.value.data.annotationCheck.blockers));
    const scopeGet = await request(origin, "/scopes/scope-http-1");
    assert.equal(scopeGet.status, 200);
    assert.equal(scopeGet.value.supervisor, "supervisor-http");
    const scopeList = await request(origin, "/scopes");
    assert.ok(scopeList.value.scopes.some((item) => item.id === "scope-http-1"));
    // 带范围发布并走真实 live 批次 + 复核队列。
    const published = await request(origin, "/releases", {
        layout: weightedRef(l), generation: 0, certificate, scope: "scope-http-1",
    });
    assert.equal(published.status, 201);
    assert.equal(published.value.data.generation, 1);
    const live = await request(origin, "/runs", {
        id: "wh-live", mode: "live", layout: l.id, pages: [weightedPage(l, "wh-live-page", { masks: ["B"] })],
    });
    assert.equal(live.status, 201);
    assert.deepEqual(live.value.data.outcomes, { marked: 0, blank: 1, review: 1 });
    const queue = await request(origin, "/runs/wh-live/reviews?state=pending");
    assert.equal(queue.status, 200);
    assert.equal(queue.value.items[0].question, "q1");
    const review = await request(origin, "/reviews", {
        run: "wh-live", page: "wh-live-page", question: "q1", reviewer: "supervisor-http",
        kind: "marked", marks: ["B"], evidence: queue.value.items[0].evidence,
    });
    assert.equal(review.status, 201);
    // 未知新路径仍按既有契约 404。
    const unknown = await request(origin, "/templates/nope/9");
    assert.equal(unknown.status, 404);
});
