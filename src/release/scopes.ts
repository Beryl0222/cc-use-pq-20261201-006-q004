import { choose, digest, id, list, object } from "../contract.js";
import { planPages, readKernel, runPage } from "../operator/execute.js";
import type { Budget, KernelRequest } from "../operator/execute.js";
import type { QuestionResult } from "../operator/decision.js";
import { readPage, readRef } from "../operator/layout.js";
import type { Layout, LayoutRef, Page } from "../operator/layout.js";
import { templateManifest } from "../release/templates.js";
import { LABELS } from "./suite.js";
import type { Label } from "./suite.js";

export interface AnnotationSample {
  group: string;
  page: Page;
  labels: Label[];
}

export interface ScopeAnnotationMismatch {
  page: string;
  question: string;
  expected: string;
  actual: string;
  reason: "label" | "kernel";
}

export interface ScopeAnnotationCheck {
  pages: number;
  questions: number;
  labelMismatches: number;
  kernelMismatches: number;
  passed: boolean;
  blockers: string[];
  examples: ScopeAnnotationMismatch[];
  fingerprint: string;
}

export interface ScopeRecord {
  id: string;
  supervisor: string;
  layout: LayoutRef;
  /** 主管确认所依据的加权证据校验证明。 */
  certificate: string;
  kernel: KernelRequest;
  annotationFingerprint: string;
  annotationCheck: ScopeAnnotationCheck;
  /** 投产范围绑定的精确模板摘要；模板改权重后旧范围不得沿用。 */
  templateFingerprints: string[];
  approved: boolean;
}

export interface ScopeRequest {
  id: string;
  supervisor: string;
  layout: LayoutRef;
  certificate: string;
  kernel: KernelRequest;
  annotations: AnnotationSample[];
}

function readAnnotationLabel(value: unknown, path: string): Label {
  const row = object(value, path, ["question", "kind", "marks"]);
  const kind = choose(row.kind, `${path}.kind`, LABELS);
  const marks = list(row.marks, `${path}.marks`, kind === "marked" ? 1 : 0, kind === "marked" ? 16 : 0)
    .map((item, index) => id(item, `${path}.marks[${index}]`));
  return { question: id(row.question, `${path}.question`), kind, marks: marks.sort() };
}

export function readScopeRequest(value: unknown): ScopeRequest {
  const row = object(value, "scope", ["id", "supervisor", "layout", "certificate", "kernel", "annotations"]);
  const scopeId = id(row.id, "scope.id");
  const supervisor = id(row.supervisor, "scope.supervisor");
  const layout = readRef(row.layout);
  if (typeof row.certificate !== "string" || !/^[0-9a-f]{64}$/.test(row.certificate)) {
    throw new Error("scope.certificate 应为 64 位十六进制摘要");
  }
  const kernel = readKernel(row.kernel);
  const annotations = list(row.annotations, "scope.annotations", 1, 32).map((item, index) => {
    const path = `annotations[${index}]`;
    const sample = object(item, path, ["group", "page", "labels"]);
    const page = readPage(sample.page, `${path}.page`);
    const labels = list(sample.labels, `${path}.labels`, 1, 64)
      .map((label, position) => readAnnotationLabel(label, `${path}.labels[${position}]`));
    const group = typeof sample.group === "string" && sample.group ? sample.group : "independent";
    return { group, page, labels };
  });
  return { id: scopeId, supervisor, layout, certificate: row.certificate, kernel, annotations };
}

function signature(result: Pick<QuestionResult, "kind" | "marks"> | Label): string {
  return [result.kind, ...[...result.marks].sort()].join(":");
}

/** 用主管的独立标注与加权算子证据核对投产范围；逐题标签与跨路径摘要都必须一致。 */
export function checkAnnotations(
  layout: Layout,
  annotations: readonly AnnotationSample[],
  kernel: KernelRequest,
  budget: Budget,
): ScopeAnnotationCheck {
  const blockers: string[] = [];
  const examples: ScopeAnnotationMismatch[] = [];
  let labelMismatches = 0;
  let kernelMismatches = 0;
  let questionCount = 0;

  const pages = annotations.map(annotation => annotation.page);
  const referencePlans = planPages(layout, pages, "sparse", budget);
  const candidatePlans = planPages(layout, pages, kernel, budget);
  const extraKernels: KernelRequest[] = kernel === "auto" ? ["integral", "striped"] : [];
  const alternatePlans = extraKernels.map(path => planPages(layout, pages, path, budget));

  annotations.forEach((annotation, pageIndex) => {
    const reference = runPage(layout, referencePlans[pageIndex]);
    const candidate = runPage(layout, candidatePlans[pageIndex]);
    const alternates = alternatePlans.map(plans => {
      const plan = plans[pageIndex];
      return plan.kernel === candidate.kernel ? candidate : runPage(layout, plan);
    });
    const labels = new Map(annotation.labels.map(label => [label.question, label]));
    if (annotation.labels.length !== layout.questions.length) {
      blockers.push(`annotation_count:${annotation.page.id}`);
    }
    for (const question of layout.questions) {
      questionCount++;
      const label = labels.get(question.id);
      if (!label) {
        blockers.push(`missing_annotation:${annotation.page.id}:${question.id}`);
        continue;
      }
      const validChoices = new Set(question.choices.map(choice => choice.id));
      if (label.marks.length > question.maxMarks || label.marks.some(mark => !validChoices.has(mark))) {
        blockers.push(`invalid_annotation:${annotation.page.id}:${question.id}`);
      }
      const direct = reference.questions.find(item => item.id === question.id)!;
      const actual = candidate.questions.find(item => item.id === question.id)!;
      if (signature(label) !== signature(actual)) {
        labelMismatches++;
        if (examples.length < 24) {
          examples.push({
            page: annotation.page.id, question: question.id, reason: "label",
            expected: signature(label), actual: signature(actual),
          });
        }
      }
      const referenceDigest = digest(direct);
      const mismatch = [actual, ...alternates.map(page => page.questions.find(item => item.id === question.id)!)]
        .map(item => digest(item))
        .find(hash => hash !== referenceDigest);
      if (mismatch) {
        kernelMismatches++;
        if (examples.length < 24) {
          examples.push({
            page: annotation.page.id, question: question.id, reason: "kernel",
            expected: referenceDigest, actual: mismatch,
          });
        }
      }
    }
  });

  if (labelMismatches) {
    blockers.push(`label_mismatch:${labelMismatches}`);
  }
  if (kernelMismatches) {
    blockers.push(`kernel_mismatch:${kernelMismatches}`);
  }
  const fingerprint = digest(annotations.map(annotation => ({
    group: annotation.group,
    page: annotation.page,
    labels: annotation.labels,
  })));
  return {
    pages: annotations.length,
    questions: questionCount,
    labelMismatches,
    kernelMismatches,
    passed: blockers.length === 0,
    blockers,
    examples,
    fingerprint,
  };
}

export function scopeTemplateFingerprints(layout: Layout): string[] {
  return templateManifest(layout).map(entry => entry.fingerprint).sort();
}

export function buildScopeRecord(request: ScopeRequest, layout: Layout, annotationCheck: ScopeAnnotationCheck): ScopeRecord {
  return {
    id: request.id,
    supervisor: request.supervisor,
    layout: { ...request.layout },
    certificate: request.certificate,
    kernel: request.kernel,
    annotationFingerprint: annotationCheck.fingerprint,
    annotationCheck,
    templateFingerprints: scopeTemplateFingerprints(layout),
    approved: annotationCheck.passed,
  };
}
