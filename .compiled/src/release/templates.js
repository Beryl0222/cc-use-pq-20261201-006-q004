import { object, reject } from "../contract.js";
import { readWeightTemplate, templateContentFingerprint, templateFingerprint } from "../operator/weights.js";
export function templateKey(ref) {
    return `${ref.id}:${ref.revision}`;
}
export function toTemplateRecord(def) {
    let weightSum = 0n;
    let nonzeroCells = 0;
    for (const weight of def.weights) {
        weightSum += BigInt(weight);
        if (weight > 0) {
            nonzeroCells++;
        }
    }
    return {
        id: def.id,
        revision: def.revision,
        width: def.width,
        height: def.height,
        weights: [...def.weights],
        nonzeroCells,
        weightSum: weightSum.toString(10),
        fingerprint: templateFingerprint(def),
        contentFingerprint: templateContentFingerprint(def),
    };
}
export function readTemplateRequest(value) {
    const row = object(value, "template", ["id", "revision", "width", "height", "weights"]);
    const def = readWeightTemplate(row, "template");
    return toTemplateRecord(def);
}
/** 列出版式实际引用的全部模板及其精确摘要与使用位置；校验证明据此绑定模板版本。 */
export function templateManifest(layout) {
    const entries = new Map();
    for (const def of layout.templates) {
        const record = toTemplateRecord(def);
        entries.set(def.id, {
            templateId: def.id,
            revision: def.revision,
            fingerprint: record.fingerprint,
            contentFingerprint: record.contentFingerprint,
            width: def.width,
            height: def.height,
            weightSum: record.weightSum,
            nonzeroCells: record.nonzeroCells,
            usedBy: [],
        });
    }
    for (const question of layout.questions) {
        for (const choice of question.choices) {
            if (!choice.weighted) {
                continue;
            }
            for (const region of ["core", "ring"]) {
                const placement = choice.weighted[region];
                const entry = entries.get(placement.template);
                if (entry) {
                    entry.usedBy.push({ question: question.id, choice: choice.id, region });
                }
            }
        }
    }
    return [...entries.values()].filter(entry => entry.usedBy.length > 0 || layout.templates.length === entries.size)
        .sort((a, b) => a.templateId < b.templateId ? -1 : a.templateId > b.templateId ? 1 : 0);
}
/**
 * 把请求中以 {id,revision} 形式引用的已登记模板解析为内联完整定义，
 * 使入账版式自包含、不可变；未登记的引用直接拒绝。
 */
export function resolveLayoutTemplateRefs(raw, registry) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return raw;
    }
    const row = raw;
    if (!Array.isArray(row.templates)) {
        return raw;
    }
    const templates = row.templates.map((entry, index) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
            return entry;
        }
        const template = entry;
        if (Array.isArray(template.weights)) {
            return entry;
        }
        if (typeof template.id === "string" && typeof template.revision === "number") {
            const record = registry.get(templateKey({ id: template.id, revision: template.revision }));
            if (!record) {
                reject(`templates[${index}] 引用了未登记的模板 ${template.id}:${template.revision}`);
            }
            return {
                id: record.id,
                revision: record.revision,
                width: record.width,
                height: record.height,
                weights: record.weights,
            };
        }
        return entry;
    });
    return { ...row, templates };
}
