import { digest } from "../contract.js";
import { probabilityUnits } from "./kernels.js";
import type { QuestionResult } from "./decision.js";
import { planPages, runPage } from "./execute.js";
import { expand } from "./layout.js";
import type { Layout, Page, Rect } from "./layout.js";
import { resolveRegion } from "./weights.js";
import type { ResolvedRegion } from "./weights.js";

export type CellStatus = "observed" | "missing_mask" | "out_of_page" | "zero_weight";

export interface TraceCell {
  gx: number;
  gy: number;
  rx: number;
  ry: number;
  /** 实例生效权重（应用补丁后）。 */
  weight: number;
  pageX: number | null;
  pageY: number | null;
  status: CellStatus;
  q: number | null;
  /** 该单元格的精确质量贡献 w*q（十进制字符串）；零权重或缺测为 "0"。 */
  contribution: string;
}

export interface TraceRegion {
  choiceId: string;
  region: "core" | "ring";
  source: "template" | "rectangle";
  templateId: string | null;
  templateRevision: number | null;
  templateFingerprint: string | null;
  placement: { x: number; y: number } | null;
  referenceWeight: string;
  effectiveWeight: string;
  mass: string;
  observedPixels: number;
  cells: TraceCell[];
}

export interface PixelContribution {
  choiceId: string;
  region: "core" | "ring";
  templateId: string | null;
  gx: number;
  gy: number;
  weight: number;
  q: number;
  mass: string;
}

export interface TracePixel {
  x: number;
  y: number;
  index: number;
  logit: number | null;
  q: number | null;
  contributions: PixelContribution[];
}

export interface MissingCell {
  choiceId: string;
  region: "core" | "ring";
  templateId: string | null;
  referenceX: number;
  referenceY: number;
  pageX: number | null;
  pageY: number | null;
  weight: number;
  reason: "null" | "outside";
}

export interface ZeroWeightCell {
  choiceId: string;
  region: "core" | "ring";
  templateId: string | null;
  referenceX: number;
  referenceY: number;
  gx: number;
  gy: number;
  reason: "template_zero" | "override_zero";
}

export interface QuestionTrace {
  layout: { id: string; revision: number; fingerprint: string };
  page: { id: string; width: number; height: number; dx: number; dy: number };
  questionId: string;
  regions: TraceRegion[];
  pixels: TracePixel[];
  missing: MissingCell[];
  intentionalZeros: ZeroWeightCell[];
  /** 按物理像素汇总的贡献窗口条目总数（含重叠）。 */
  pixelWindowCount: number;
  /** 同一物理像素被多个窗口贡献的条目。 */
  overlappingPixels: Array<{ x: number; y: number; windowCount: number }>;
  recomputed: QuestionResult;
  recordedDigest: string | null;
  consistent: boolean;
}

interface RegionTraceResult {
  region: TraceRegion;
  pixels: TracePixel[];
  missing: MissingCell[];
  zeros: ZeroWeightCell[];
}

function newPixel(pixelIndex: number, px: number, py: number, logit: number | null, q: number): TracePixel {
  return { x: px, y: py, index: pixelIndex, logit, q, contributions: [] };
}

function traceWeightedRegion(page: Page, region: ResolvedRegion): RegionTraceResult {
  const cells: TraceCell[] = [];
  const pixelMap = new Map<number, TracePixel>();
  const missing: MissingCell[] = [];
  const zeros: ZeroWeightCell[] = [];
  let effectiveWeight = 0n;
  let mass = 0n;
  let observedPixels = 0;

  // 枚举模板网格的全部单元格，包括零权重，以区分有意留白与缺测。
  for (let index = 0; index < region.template.weights.length; index++) {
    const gx = index % region.template.width;
    const gy = Math.floor(index / region.template.width);
    const baseWeight = region.template.weights[index];
    const overridden = region.overrides.has(index);
    const weight = overridden ? region.overrides.get(index)! : baseWeight;
    const rx = region.originX + gx;
    const ry = region.originY + gy;
    const px = rx + page.dx;
    const py = ry + page.dy;
    const inPage = px >= 0 && px < page.width && py >= 0 && py < page.height;

    if (weight === 0) {
      zeros.push({
        choiceId: region.choiceId,
        region: region.region,
        templateId: region.template.id,
        referenceX: rx,
        referenceY: ry,
        gx,
        gy,
        reason: overridden ? "override_zero" : "template_zero",
      });
      cells.push({
        gx, gy, rx, ry, weight: 0,
        pageX: inPage ? px : null, pageY: inPage ? py : null,
        status: "zero_weight", q: null, contribution: "0",
      });
      continue;
    }

    if (!inPage) {
      missing.push({
        choiceId: region.choiceId, region: region.region, templateId: region.template.id,
        referenceX: rx, referenceY: ry, pageX: px, pageY: py, weight, reason: "outside",
      });
      cells.push({
        gx, gy, rx, ry, weight, pageX: px, pageY: py,
        status: "out_of_page", q: null, contribution: "0",
      });
      continue;
    }

    const pixelIndex = py * page.width + px;
    const logit = page.logits[pixelIndex];
    if (logit === null) {
      missing.push({
        choiceId: region.choiceId, region: region.region, templateId: region.template.id,
        referenceX: rx, referenceY: ry, pageX: px, pageY: py, weight, reason: "null",
      });
      cells.push({
        gx, gy, rx, ry, weight, pageX: px, pageY: py,
        status: "missing_mask", q: null, contribution: "0",
      });
      continue;
    }

    const q = probabilityUnits(logit);
    const contribution = BigInt(weight) * BigInt(q);
    effectiveWeight += BigInt(weight);
    mass += contribution;
    observedPixels++;
    cells.push({
      gx, gy, rx, ry, weight, pageX: px, pageY: py,
      status: "observed", q, contribution: contribution.toString(10),
    });

    let pixel = pixelMap.get(pixelIndex);
    if (!pixel) {
      pixel = newPixel(pixelIndex, px, py, logit, q);
      pixelMap.set(pixelIndex, pixel);
    }
    pixel.contributions.push({
      choiceId: region.choiceId,
      region: region.region,
      templateId: region.template.id,
      gx, gy, weight, q,
      mass: contribution.toString(10),
    });
  }

  return {
    region: {
      choiceId: region.choiceId,
      region: region.region,
      source: "template",
      templateId: region.template.id,
      templateRevision: region.template.revision,
      templateFingerprint: region.template.fingerprint,
      placement: { x: region.originX, y: region.originY },
      referenceWeight: region.referenceWeight.toString(10),
      effectiveWeight: effectiveWeight.toString(10),
      mass: mass.toString(10),
      observedPixels,
      cells,
    },
    pixels: [...pixelMap.values()],
    missing,
    zeros,
  };
}

/** 矩形版式背景环的四个参考坐标带（与 geometry.bandParts 同构）。 */
function referenceRingRects(core: Rect, border: number): Rect[] {
  const outer = expand(core, border);
  return [
    { x0: outer.x0, x1: outer.x1, y0: outer.y0, y1: core.y0 },
    { x0: outer.x0, x1: outer.x1, y0: core.y1, y1: outer.y1 },
    { x0: outer.x0, x1: core.x0, y0: core.y0, y1: core.y1 },
    { x0: core.x1, x1: outer.x1, y0: core.y0, y1: core.y1 },
  ].filter(rect => rect.x0 < rect.x1 && rect.y0 < rect.y1);
}

/** 矩形区域的取证视图：权重恒为 1，枚举参考坐标并按 dx/dy 映射到页面，裁剪/掩码逐格分类。 */
function traceRectangleRegion(
  page: Page,
  choiceId: string,
  kind: "core" | "ring",
  refRects: Rect[],
): RegionTraceResult {
  const cells: TraceCell[] = [];
  const pixelMap = new Map<number, TracePixel>();
  const missing: MissingCell[] = [];
  let effectiveWeight = 0n;
  let mass = 0n;
  let observedPixels = 0;
  let referenceCells = 0;
  for (const rect of refRects) {
    for (let ry = rect.y0; ry < rect.y1; ry++) {
      for (let rx = rect.x0; rx < rect.x1; rx++) {
        referenceCells++;
        const px = rx + page.dx;
        const py = ry + page.dy;
        const inPage = px >= 0 && px < page.width && py >= 0 && py < page.height;
        if (!inPage) {
          missing.push({
            choiceId, region: kind, templateId: null,
            referenceX: rx, referenceY: ry, pageX: px, pageY: py, weight: 1, reason: "outside",
          });
          cells.push({ gx: -1, gy: -1, rx, ry, weight: 1, pageX: px, pageY: py, status: "out_of_page", q: null, contribution: "0" });
          continue;
        }
        const pixelIndex = py * page.width + px;
        const logit = page.logits[pixelIndex];
        if (logit === null) {
          missing.push({
            choiceId, region: kind, templateId: null,
            referenceX: rx, referenceY: ry, pageX: px, pageY: py, weight: 1, reason: "null",
          });
          cells.push({ gx: -1, gy: -1, rx, ry, weight: 1, pageX: px, pageY: py, status: "missing_mask", q: null, contribution: "0" });
          continue;
        }
        const q = probabilityUnits(logit);
        const contribution = BigInt(q);
        effectiveWeight += 1n;
        mass += contribution;
        observedPixels++;
        cells.push({ gx: -1, gy: -1, rx, ry, weight: 1, pageX: px, pageY: py, status: "observed", q, contribution: contribution.toString(10) });
        let pixel = pixelMap.get(pixelIndex);
        if (!pixel) {
          pixel = newPixel(pixelIndex, px, py, logit, q);
          pixelMap.set(pixelIndex, pixel);
        }
        pixel.contributions.push({ choiceId, region: kind, templateId: null, gx: -1, gy: -1, weight: 1, q, mass: contribution.toString(10) });
      }
    }
  }
  return {
    region: {
      choiceId, region: kind, source: "rectangle", templateId: null, templateRevision: null,
      templateFingerprint: null, placement: null,
      referenceWeight: String(referenceCells),
      effectiveWeight: effectiveWeight.toString(10),
      mass: mass.toString(10), observedPixels, cells,
    },
    pixels: [...pixelMap.values()],
    missing,
    zeros: [],
  };
}

function mergePixels(target: Map<number, TracePixel>, incoming: TracePixel[]): void {
  for (const pixel of incoming) {
    const existing = target.get(pixel.index);
    if (existing) {
      existing.contributions.push(...pixel.contributions);
    } else {
      target.set(pixel.index, pixel);
    }
  }
}

/**
 * 对某道题做反查取证：枚举每个选项核心/背景区域的全部参考单元格，
 * 区分零权重有意留白与非零权重缺测，并按物理像素汇总多个窗口的各自贡献。
 * 原始热图由调用方随请求提供，服务端不持久化张量。
 */
export function buildQuestionTrace(layout: Layout, page: Page, questionId: string, recorded: QuestionResult | null = null): QuestionTrace {
  const question = layout.questions.find(item => item.id === questionId);
  if (!question) {
    throw new Error(`版式 ${layout.id}:${layout.revision} 没有题目 ${questionId}`);
  }
  const templateMap = new Map(layout.templates.map(template => [template.id, template]));
  const regions: TraceRegion[] = [];
  const pixelByIndex = new Map<number, TracePixel>();
  const missing: MissingCell[] = [];
  const intentionalZeros: ZeroWeightCell[] = [];

  question.choices.forEach((choice) => {
    const results: RegionTraceResult[] = [];
    if (choice.weighted) {
      const coreRegion = resolveRegion(choice.id, "core", choice.weighted.core, templateMap, layout);
      const ringRegion = resolveRegion(choice.id, "ring", choice.weighted.ring, templateMap, layout);
      results.push(traceWeightedRegion(page, coreRegion), traceWeightedRegion(page, ringRegion));
    } else {
      results.push(
        traceRectangleRegion(page, choice.id, "core", [choice.core]),
        traceRectangleRegion(page, choice.id, "ring", referenceRingRects(choice.core, choice.border)),
      );
    }
    for (const result of results) {
      regions.push(result.region);
      mergePixels(pixelByIndex, result.pixels);
      missing.push(...result.missing);
      intentionalZeros.push(...result.zeros);
    }
  });

  const pixels = [...pixelByIndex.values()].sort((a, b) => a.index - b.index);
  const overlappingPixels = pixels
    .filter(pixel => pixel.contributions.length > 1)
    .map(pixel => ({ x: pixel.x, y: pixel.y, windowCount: pixel.contributions.length }));

  // 用精确稀疏路径重算该题，作为取证的算子对照。
  const [plan] = planPages(layout, [page], "sparse", { scratchBytes: 0, visits: Number.MAX_SAFE_INTEGER });
  const recomputedPage = runPage(layout, plan);
  const recomputed = recomputedPage.questions.find(item => item.id === questionId)!;
  const recordedDigest = recorded ? digest(recorded) : null;
  const consistent = recorded ? digest(recorded) === digest(recomputed) : true;

  return {
    layout: { id: layout.id, revision: layout.revision, fingerprint: digest(layout) },
    page: { id: page.id, width: page.width, height: page.height, dx: page.dx, dy: page.dy },
    questionId,
    regions,
    pixels,
    missing,
    intentionalZeros,
    pixelWindowCount: pixels.reduce((sum, pixel) => sum + pixel.contributions.length, 0),
    overlappingPixels,
    recomputed,
    recordedDigest,
    consistent,
  };
}
