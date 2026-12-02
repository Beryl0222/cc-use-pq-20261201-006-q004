import { ContractError, conflict, digest, id, integer, list, missing, object, reject } from "../contract.js";
import { DEFAULT_BUDGET, readKernel } from "../operator/execute.js";
import { checkAlignment, layoutKey, normalizeLayoutInput, readLayout, readPage, readRef } from "../operator/layout.js";
import { profile } from "../operator/profile.js";
import { normalizeDevices } from "../operator/devices.js";
import { buildQuestionTrace } from "../operator/trace.js";
import { analyzeTemplateImpact } from "../operator/impact.js";
import { readWeightTemplate } from "../operator/weights.js";
import { activate, getLayout, readActivation, readCertificate, releaseUsable } from "../release/catalog.js";
import { characterize, readSuite } from "../release/suite.js";
import { qualify } from "../release/verify.js";
import { readTemplateRequest, resolveLayoutTemplateRefs, templateKey, templateManifest } from "../release/templates.js";
import { buildScopeRecord, checkAnnotations, readScopeRequest } from "../release/scopes.js";
import { executeBatch, readPages, readRun, runHeader } from "./batch.js";
import { replayRun } from "./replay.js";
import { checkReview, readReview, reviewKey, reviewQueue } from "./review.js";
import { GENESIS, Journal } from "./journal.js";
export class Workbench {
    layouts = new Map();
    suites = new Map();
    reports = new Map();
    releases = new Map();
    runs = new Map();
    reviews = new Map();
    templates = new Map();
    scopes = new Map();
    journal;
    budget;
    index = 0;
    previous = GENESIS;
    constructor(directory, budget = DEFAULT_BUDGET) {
        this.budget = { ...budget };
        this.journal = new Journal(directory);
        this.refresh();
    }
    refresh() {
        const last = this.journal.lastIndex();
        if (last < this.index) {
            this.broken("已加载的记录尾部消失");
        }
        if (this.index < last) {
            // 另一进程的硬链接可能刚可见。应在返回读取或重试结果前确保目录已同步。
            this.journal.ensureDurable();
        }
        while (this.index < last) {
            const entry = this.journal.read(this.index + 1, this.previous);
            if (!entry) {
                this.broken(`记录序列缺少第 ${this.index + 1} 项`);
            }
            this.apply(entry.event);
            this.index = entry.index;
            this.previous = entry.hash;
        }
    }
    broken(message) {
        throw new ContractError("ledger_damaged", message, 503);
    }
    apply(event) {
        switch (event.type) {
            case "layout": {
                const key = layoutKey(event.layout);
                if (this.layouts.has(key)) {
                    this.broken("版式修订重复入账");
                }
                this.layouts.set(key, event.layout);
                return;
            }
            case "suite": {
                const { registered } = event;
                if (this.suites.has(registered.suite.id) || !this.layouts.has(layoutKey(registered.suite.layout))) {
                    this.broken("校验集重复或缺少版式");
                }
                this.suites.set(registered.suite.id, registered);
                return;
            }
            case "qualification": {
                const { report } = event;
                const suite = this.suites.get(report.suite.id);
                if (this.reports.has(report.certificate) || !suite || suite.summary.fingerprint !== report.suite.fingerprint) {
                    this.broken("校验证明重复或校验集引用无效");
                }
                this.reports.set(report.certificate, report);
                return;
            }
            case "release": {
                const { release } = event;
                const history = this.releases.get(release.layout.id) ?? [];
                const report = this.reports.get(release.certificate);
                if (release.generation !== history.length + 1 || !report?.passed
                    || layoutKey(report.layout) !== layoutKey(release.layout)) {
                    this.broken("发布记录缺代或未引用有效证明");
                }
                history.push(release);
                this.releases.set(release.layout.id, history);
                return;
            }
            case "run": {
                const { run } = event;
                if (this.runs.has(run.id) || !this.layouts.has(layoutKey(run.layout))) {
                    this.broken("批次重复或引用缺失版式");
                }
                if (run.generation !== null) {
                    const source = this.releases.get(run.layout.id)?.[run.generation - 1];
                    if (!source || source.certificate !== run.certificate || source.layout.revision !== run.layout.revision) {
                        this.broken("批次引用的发布代与证据不一致");
                    }
                }
                this.runs.set(run.id, run);
                return;
            }
            case "review": {
                const { review } = event;
                const run = this.runs.get(review.run);
                const entries = this.reviews.get(review.run) ?? new Map();
                const key = reviewKey(review);
                if (!run || entries.has(key)) {
                    this.broken("人工确认重复或缺少在线批次");
                }
                checkReview(run, getLayout(this.layouts, run.layout), review);
                entries.set(key, review);
                this.reviews.set(review.run, entries);
                return;
            }
            case "template": {
                const key = templateKey(event.template);
                if (this.templates.has(key)) {
                    this.broken("权重模板修订重复入账");
                }
                this.templates.set(key, event.template);
                return;
            }
            case "scope": {
                if (this.scopes.has(event.scope.id)) {
                    this.broken("投产范围重复入账");
                }
                this.scopes.set(event.scope.id, event.scope);
                return;
            }
            default:
                this.broken("无法识别记录类型");
        }
    }
    transact(decide) {
        for (let attempt = 0; attempt < 8; attempt++) {
            this.refresh();
            const { result, event } = decide();
            if (!event) {
                return structuredClone(result);
            }
            const written = this.journal.append(this.index + 1, this.previous, event);
            if (written) {
                this.apply(written.event);
                this.index = written.index;
                this.previous = written.hash;
                return structuredClone(result);
            }
        }
        throw new ContractError("ledger_busy", "记录争用，请用同一输入重试", 503);
    }
    registerLayout(value) {
        this.refresh();
        const normalizedInput = normalizeLayoutInput(value);
        const resolved = resolveLayoutTemplateRefs(normalizedInput, this.templates);
        const layout = readLayout(resolved);
        return this.transact(() => {
            const current = this.layouts.get(layoutKey(layout));
            if (current && digest(current) !== digest(layout)) {
                conflict("已登记版式修订内容不同");
            }
            return {
                result: { data: current ?? layout, replay: Boolean(current) },
                event: current ? undefined : { type: "layout", layout },
            };
        });
    }
    layout(idValue, revision) {
        this.refresh();
        return structuredClone(getLayout(this.layouts, readRef({ id: idValue, revision })));
    }
    registerTemplate(value) {
        const record = readTemplateRequest(value);
        return this.transact(() => {
            const key = templateKey(record);
            const current = this.templates.get(key);
            if (current && current.fingerprint !== record.fingerprint) {
                conflict("已登记模板修订内容不同");
            }
            return {
                result: { data: current ?? record, replay: Boolean(current) },
                event: current ? undefined : { type: "template", template: record },
            };
        });
    }
    template(idValue, revision) {
        this.refresh();
        const revisionValue = integer(revision, "template.revision", 1, 2_147_483_647);
        const record = this.templates.get(templateKey({ id: id(idValue, "template.id"), revision: revisionValue }));
        if (!record) {
            missing("未登记该权重模板修订");
        }
        return structuredClone(record);
    }
    listTemplates() {
        this.refresh();
        return [...this.templates.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : a.revision - b.revision)
            .map(record => structuredClone(record));
    }
    /** 模板小段权重更正后，核对所有平移实例在给定原图上的覆盖与质量变化。 */
    templateImpact(value) {
        const row = object(value, "templateImpact", ["current", "candidate", "template", "base", "patch", "changes", "pages", "layouts"]);
        this.refresh();
        const current = this.resolveTemplateRef(row.current ?? row.base, "current");
        let candidate;
        if (row.candidate !== undefined || row.template !== undefined) {
            candidate = readWeightTemplate(row.candidate ?? row.template, "candidate");
        }
        else if (row.patch !== undefined || row.changes !== undefined) {
            const patch = Array.isArray(row.patch) ? row.patch : row.changes;
            const patched = this.applyPatch(current, patch, "patch");
            candidate = patched;
        }
        else {
            reject("模板核对需要提供 candidate 完整模板或 patch 权重补丁");
        }
        const pages = row.pages === undefined ? [] : readPages(row.pages);
        const layoutRefs = row.layouts === undefined ? null : (Array.isArray(row.layouts) ? row.layouts : []).map(item => readRef(item));
        const layouts = [...this.layouts.values()];
        return analyzeTemplateImpact({ layouts, current, candidate, pages, budget: this.budget, layoutRefs });
    }
    resolveTemplateRef(value, path) {
        if (value && typeof value === "object" && !Array.isArray(value) && Array.isArray(value.weights)) {
            return readWeightTemplate(value, path);
        }
        const ref = readRef(value);
        const record = this.templates.get(templateKey(ref));
        if (!record) {
            missing("模板核对引用了未登记的权重模板修订");
        }
        return { id: record.id, revision: record.revision, width: record.width, height: record.height, weights: [...record.weights] };
    }
    applyPatch(base, patchValue, path) {
        const entries = list(patchValue, path, 0, base.width * base.height);
        const weights = [...base.weights];
        const seen = new Set();
        for (const [index, item] of entries.entries()) {
            const change = object(item, `${path}[${index}]`, ["x", "y", "weight"]);
            const x = integer(change.x, `${path}[${index}].x`, 0, base.width - 1);
            const y = integer(change.y, `${path}[${index}].y`, 0, base.height - 1);
            const weight = integer(change.weight, `${path}[${index}].weight`, 0, 65_535);
            const cellIndex = y * base.width + x;
            if (seen.has(cellIndex)) {
                conflict(`${path} 对同一模板像素重复修改`);
            }
            seen.add(cellIndex);
            weights[cellIndex] = weight;
        }
        return { ...base, weights };
    }
    /** 从被判复核的题反查取证：必须随请求提供原始热图，服务端不持久化张量。 */
    trace(value) {
        const raw = (value ?? {});
        // 兼容 runId/pageId/questionId/image|source|tensor 等常见报文命名。
        const imageCandidate = raw.image ?? raw.source ?? raw.tensor
            ?? (raw.page && typeof raw.page === "object" && !Array.isArray(raw.page) ? raw.page : undefined);
        const pageIdCandidate = raw.pageId ?? raw.pageRef
            ?? (typeof raw.page === "string" ? raw.page : undefined);
        const normalized = {
            run: raw.run ?? raw.runId,
            page: pageIdCandidate,
            question: raw.question ?? raw.questionId,
            layout: raw.layout ?? raw.layoutRef,
            image: imageCandidate,
        };
        const row = object(normalized, "trace", ["run", "page", "question", "layout", "image"]);
        const questionId = id(row.question, "question");
        const image = readPage(row.image, "image");
        this.refresh();
        let layout;
        let recorded = null;
        let runRef = null;
        if (row.run !== undefined) {
            const runId = id(row.run, "run");
            runRef = { id: runId };
            const run = this.runs.get(runId);
            if (!run) {
                missing("未找到该批次");
            }
            layout = getLayout(this.layouts, run.layout);
            const pageId = row.page === undefined ? image.id : id(row.page, "page");
            const pageResult = run.pages.find(page => page.id === pageId);
            if (!pageResult) {
                missing("该批次下没有对应的页面证据");
            }
            recorded = pageResult.questions.find(question => question.id === questionId) ?? null;
            if (!recorded) {
                missing("该批次下没有对应的题目");
            }
        }
        else {
            if (row.layout === undefined) {
                reject("取证请求需要 run 或 layout 引用");
            }
            layout = getLayout(this.layouts, readRef(row.layout));
        }
        checkAlignment(layout, image);
        const trace = buildQuestionTrace(layout, image, questionId, recorded);
        return { ...trace, run: runRef ? { id: runRef.id } : null };
    }
    registerScope(value) {
        const request = readScopeRequest(value);
        return this.transact(() => {
            const layout = getLayout(this.layouts, request.layout);
            const report = this.reports.get(request.certificate);
            if (!report) {
                missing("未登记该投产范围所引用的校验证明");
            }
            if (!report.passed || report.certificate !== request.certificate
                || layoutKey(report.layout) !== layoutKey(request.layout)) {
                conflict("投产范围缺少匹配的通过证明");
            }
            if (digest(report.templates) !== digest(templateManifest(layout))) {
                conflict("校验证明绑定的模板版本与当前版式不一致，模板改权重后旧资格不得沿用");
            }
            const check = checkAnnotations(layout, request.annotations, request.kernel, this.budget);
            const record = buildScopeRecord(request, layout, check);
            const current = this.scopes.get(request.id);
            if (current) {
                if (digest(current) !== digest(record)) {
                    conflict("投产范围标识已经指向其他内容");
                }
                return { result: { data: current, replay: true } };
            }
            return { result: { data: record, replay: false }, event: { type: "scope", scope: record } };
        });
    }
    scope(scopeIdValue) {
        this.refresh();
        const record = this.scopes.get(id(scopeIdValue, "scope"));
        if (!record) {
            missing("未登记该投产范围");
        }
        return structuredClone(record);
    }
    listScopes() {
        this.refresh();
        return [...this.scopes.values()].sort((a, b) => a.id < b.id ? -1 : 1).map(record => structuredClone(record));
    }
    registerSuite(value) {
        const suite = readSuite(value);
        return this.transact(() => {
            const current = this.suites.get(suite.id);
            const summary = characterize(suite, getLayout(this.layouts, suite.layout));
            if (current && current.summary.fingerprint !== summary.fingerprint) {
                conflict("校验集标识已经指向其他内容");
            }
            return {
                result: { data: current?.summary ?? summary, replay: Boolean(current) },
                event: current ? undefined : { type: "suite", registered: { suite, summary } },
            };
        });
    }
    suite(suiteId) {
        this.refresh();
        const registered = this.suites.get(id(suiteId, "suite"));
        if (!registered) {
            missing("未登记该校验集");
        }
        return structuredClone(registered.summary);
    }
    verify(value) {
        const row = object(value, "qualification", ["suite", "kernel", "devices"]);
        const suiteId = id(row.suite, "suite");
        const kernel = readKernel(row.kernel);
        const devices = row.devices === undefined ? undefined : normalizeDevices(row.devices, this.budget);
        return this.transact(() => {
            const registered = this.suites.get(suiteId);
            if (!registered) {
                missing("未登记该校验集");
            }
            const layout = getLayout(this.layouts, registered.suite.layout);
            const report = qualify(registered.suite, registered.summary, layout, kernel, this.budget, devices);
            const current = this.reports.get(report.certificate);
            return {
                result: { data: current ?? report, replay: Boolean(current) },
                event: current ? undefined : { type: "qualification", report },
            };
        });
    }
    qualification(certificate) {
        this.refresh();
        const value = this.reports.get(readCertificate(certificate));
        if (!value) {
            missing("未登记该校验证明");
        }
        return structuredClone(value);
    }
    publish(value) {
        const input = readActivation(value);
        return this.transact(() => {
            const history = this.releases.get(input.layout.id) ?? [];
            const prior = history[input.generation];
            if (prior && prior.certificate === input.certificate && layoutKey(prior.layout) === layoutKey(input.layout)) {
                return { result: { data: prior, replay: true } };
            }
            getLayout(this.layouts, input.layout);
            if (input.scope !== undefined) {
                const scope = this.scopes.get(id(input.scope, "scope"));
                if (!scope) {
                    missing("未登记该主管投产范围");
                }
                if (!scope.approved || layoutKey(scope.layout) !== layoutKey(input.layout)
                    || scope.certificate !== input.certificate) {
                    conflict("投产范围与发布的版式或加权证据不匹配");
                }
            }
            const report = this.reports.get(input.certificate);
            const release = activate(history.at(-1), input, report, this.budget);
            return { result: { data: release, replay: false }, event: { type: "release", release } };
        });
    }
    releaseHistory(layoutId, limit, before) {
        this.refresh();
        const entries = this.releases.get(id(layoutId, "layout")) ?? [];
        const end = before === null ? entries.length : Math.min(before - 1, entries.length);
        return structuredClone(entries.slice(Math.max(0, end - limit), end).reverse());
    }
    profile(value) {
        const request = object(value, "profile", ["layout", "pages", "devices"]);
        const layout = readRef(request.layout);
        const pages = readPages(request.pages);
        const devices = request.devices === undefined ? undefined : normalizeDevices(request.devices, this.budget);
        this.refresh();
        return profile(getLayout(this.layouts, layout), pages, this.budget, devices);
    }
    submit(value) {
        const request = readRun(value);
        const fingerprint = digest(request);
        return this.transact(() => {
            const prior = this.runs.get(request.id);
            if (prior) {
                if (prior.inputDigest !== fingerprint) {
                    conflict("批次标识已经绑定其他输入");
                }
                return { result: { data: runHeader(prior), replay: true } };
            }
            let kernel = request.kernel;
            let release = null;
            let layout;
            if (typeof request.target === "string") {
                release = this.releases.get(request.target)?.at(-1) ?? null;
                if (!release) {
                    missing("该版式没有已发布修订");
                }
                if (request.requestedGeneration !== null && request.requestedGeneration !== release.generation) {
                    conflict("在线批次引用的发布代已切换");
                }
                releaseUsable(release, this.budget);
                layout = getLayout(this.layouts, release.layout);
                kernel = release.kernel;
            }
            else {
                layout = getLayout(this.layouts, request.target);
            }
            const run = executeBatch(request, layout, kernel, release, this.budget);
            return { result: { data: runHeader(run), replay: false }, event: { type: "run", run } };
        });
    }
    replay(value) {
        const request = readRun(value);
        this.refresh();
        const run = this.requireRun(request.id);
        return replayRun(run, request, getLayout(this.layouts, run.layout), this.budget);
    }
    submitReview(value) {
        const input = readReview(value);
        return this.transact(() => {
            const run = this.requireRun(input.run);
            const prior = this.reviews.get(run.id)?.get(reviewKey(input));
            if (prior && digest(prior) !== digest(input)) {
                conflict("该题已有人工确认");
            }
            if (!prior) {
                checkReview(run, getLayout(this.layouts, run.layout), input);
            }
            return {
                result: { data: prior ?? input, replay: Boolean(prior) },
                event: prior ? undefined : { type: "review", review: input },
            };
        });
    }
    queue(runId, offset, limit, pendingOnly) {
        this.refresh();
        const run = this.requireRun(runId);
        return structuredClone(reviewQueue(run, this.reviews.get(run.id) ?? new Map(), offset, limit, pendingOnly));
    }
    requireRun(runId) {
        const result = this.runs.get(id(runId, "run"));
        if (!result) {
            missing("未找到该批次");
        }
        return result;
    }
    run(runId) {
        this.refresh();
        return structuredClone(runHeader(this.requireRun(runId)));
    }
    page(runId, pageId) {
        this.refresh();
        const safePageId = id(pageId, "page");
        const result = this.runs.get(id(runId, "run"))?.pages.find(page => page.id === safePageId);
        if (!result) {
            missing("未找到该批次的页面证据");
        }
        return structuredClone(result);
    }
}
