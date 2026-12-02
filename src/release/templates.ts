import { object, reject } from "../contract.js";
import { readWeightTemplate, templateContentFingerprint, templateFingerprint } from "../operator/weights.js";
import type { WeightTemplateDef } from "../operator/weights.js";
import type { Layout, LayoutRef } from "../operator/layout.js";

export interface TemplateRecord {
  id: string;
  revision: number;
  width: number;
  height: number;
  weights: number[];
  /** 非零权重单元格数。 */
  nonzeroCells: number;
  /** 参考权重和（十进制字符串，可能超过 Number 安全整数? 实际上限 < 2^53，仍统一字符串）。 */
  weightSum: string;
  /** 含标识与修订的完整模板摘要（资格绑定此值，禁止按前缀或模板标识借用）。 */
  fingerprint: string;
  /** 仅由网格与权重决定的内容摘要。 */
  contentFingerprint: string;
}

export function templateKey(ref: LayoutRef | { id: string; revision: number }): string {
  return `${ref.id}:${ref.revision}`;
}

export function toTemplateRecord(def: WeightTemplateDef): TemplateRecord {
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

export function readTemplateRequest(value: unknown): TemplateRecord {
  const row = object(value, "template", ["id", "revision", "width", "height", "weights"]);
  const def = readWeightTemplate(row, "template");
  return toTemplateRecord(def);
}

export interface TemplateManifestUsage {
  question: string;
  choice: string;
  region: "core" | "ring";
}

export interface TemplateManifestEntry {
  templateId: string;
  revision: number;
  fingerprint: string;
  contentFingerprint: string;
  width: number;
  height: number;
  weightSum: string;
  nonzeroCells: number;
  usedBy: TemplateManifestUsage[];
}

/** 列出版式实际引用的全部模板及其精确摘要与使用位置；校验证明据此绑定模板版本。 */
export function templateManifest(layout: Layout): TemplateManifestEntry[] {
  const entries = new Map<string, TemplateManifestEntry>();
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
      for (const region of ["core", "ring"] as const) {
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
export function resolveLayoutTemplateRefs(raw: unknown, registry: ReadonlyMap<string, TemplateRecord>): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return raw;
  }
  const row = raw as Record<string, unknown>;
  if (!Array.isArray(row.templates)) {
    return raw;
  }
  const templates = row.templates.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return entry;
    }
    const template = entry as Record<string, unknown>;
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
