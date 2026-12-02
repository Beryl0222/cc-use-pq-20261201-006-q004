import { decide, weightedEvidence, evidence } from "./decision.js";
import type { ChoiceEvidence, QuestionResult } from "./decision.js";
import { allocateTable, populateTable, tableBox, sparsePool } from "./kernels.js";
import type { Pool, Tables, WindowPool } from "./kernels.js";
import type { StripePlan } from "./stripes.js";
import type { Layout, Page, Rect } from "./layout.js";
import type { PageGeometry, Window } from "./geometry.js";
import { buildQCache, reduceRegion } from "./weights.js";
import type { ExactRegionPool } from "./weights.js";
import type { PagePlan, PageResult } from "./execute.js";

const STRIPE_ROW_LIMIT = 64;

/** 加权条带计划：条带内同时容纳矩形积分表与加权概率缓存的行预算。 */
export function planWeightedStripes(page: { width: number; height: number }, data: PageGeometry, scratch: number): StripePlan | null {
  // 每行：矩形前缀表 12 字节/角点 + 加权概率缓存 4 字节/像素。
  const rowBytes = (page.width + 1) * 12 + page.width * 4;
  const rows = Math.min(page.height, STRIPE_ROW_LIMIT, Math.floor(scratch / rowBytes) - 1);
  if (rows < 1) {
    return null;
  }
  const stripeCount = Math.ceil(page.height / rows);
  const coverage = new Int32Array(stripeCount + 1);
  let visits = 0;
  let rowsToPopulate = 0;
  const weightedBounds: Array<{ bounds: Rect; cells: number }> = [];
  for (const window of data.windows.flat()) {
    if (!window.weighted) {
      if (window.outer.y0 < window.outer.y1) {
        const start = Math.floor(window.outer.y0 / rows);
        const end = Math.ceil(window.outer.y1 / rows);
        coverage[start]++;
        coverage[end]--;
        visits += (end - start) * 8;
      }
      continue;
    }
    weightedBounds.push(
      { bounds: window.weighted.corePageBounds, cells: window.weighted.core.cells.length },
      { bounds: window.weighted.ringPageBounds, cells: window.weighted.ring.cells.length },
    );
  }
  for (const entry of weightedBounds) {
    const { bounds, cells } = entry;
    if (bounds.y0 >= bounds.y1) {
      continue;
    }
    const start = Math.floor(bounds.y0 / rows);
    const end = Math.ceil(bounds.y1 / rows);
    coverage[start]++;
    coverage[end]--;
    // 每个条带激活时都会按切片扫描该区域单元格，按激活条带数预留访问量。
    visits += cells * (end - start);
  }
  let active = 0;
  for (let stripe = 0; stripe < stripeCount; stripe++) {
    active += coverage[stripe];
    if (active) {
      rowsToPopulate += Math.min(rows, page.height - stripe * rows);
    }
  }
  visits += rowsToPopulate * page.width;
  const tableBytes = (rows + 1) * (page.width + 1) * 12;
  const qBytes = rows * page.width * 4;
  return { rows, visits, bytes: tableBytes + qBytes };
}

function rectEvidenceFor(window: Window, pool: WindowPool, choiceId: string) {
  return evidence(choiceId, window, pool);
}

/** 稀疏路径：矩形窗口走既有逐像素累加；加权区域走共享的精确单元格归约。 */
function sparseQuestionEvidence(layout: Layout, plan: PagePlan, index: number): ChoiceEvidence[] {
  const page = plan.page;
  return layout.questions[index].choices.map((choice, position) => {
    const window = plan.data.windows[index][position];
    if (window.weighted) {
      const core = reduceRegion(page, window.weighted.core);
      const ring = reduceRegion(page, window.weighted.ring);
      return weightedEvidence(choice.id, core, ring, window.weighted.core, window.weighted.ring);
    }
    return rectEvidenceFor(window, sparsePool(page, window), choice.id);
  });
}

/** 整页路径：一次构建前缀表与概率单位缓存，矩形用角点查询，加权用缓存单元格。 */
function integralQuestionEvidence(layout: Layout, plan: PagePlan, index: number): ChoiceEvidence[] {
  const page = plan.page;
  const tables: Tables = allocateTable(page.width, page.height);
  populateTable(tables, page, 0, page.height);
  const qCache = plan.data.hasWeighted ? buildQCache(page) : undefined;
  const tablePool = (window: Window): WindowPool => {
    const whole = tableBox(tables, window.outer);
    const core = tableBox(tables, window.core);
    return { core, ring: { count: whole.count - core.count, sum: whole.sum - core.sum } };
  };
  return layout.questions[index].choices.map((choice, position) => {
    const window = plan.data.windows[index][position];
    if (window.weighted) {
      const core = reduceRegion(page, window.weighted.core, { qCache });
      const ring = reduceRegion(page, window.weighted.ring, { qCache });
      return weightedEvidence(choice.id, core, ring, window.weighted.core, window.weighted.ring);
    }
    return rectEvidenceFor(window, tablePool(window), choice.id);
  });
}

interface RectAccumulator {
  window: Window;
  core: Pool;
  outer: Pool;
}

/** 条带路径：矩形窗口复用条带积分表；加权区域按行切片精确累加，掩码与边界逐格生效。 */
function stripedQuestionEvidence(layout: Layout, plan: PagePlan, index: number): ChoiceEvidence[] {
  const page = plan.page;
  const planStripes = plan.stripes!;
  const rows = planStripes.rows;

  // 矩形窗口的条带累加器（与 stripes.stripePool 相同的差分驱动方式）。
  const rectAccs = new Map<Window, RectAccumulator>();
  const rectStarts: RectAccumulator[] = [];
  for (const window of plan.data.windows.flat()) {
    if (window.weighted) {
      continue;
    }
    const acc: RectAccumulator = { window, core: { count: 0, sum: 0 }, outer: { count: 0, sum: 0 } };
    rectAccs.set(window, acc);
    if (window.outer.y0 < window.outer.y1) {
      rectStarts.push(acc);
    }
  }
  rectStarts.sort((a, b) => a.window.outer.y0 - b.window.outer.y0);

  // 加权区域的跨条带精确累加器，按 Window 持有核心/背景两个池。
  const weightedAccs = new Map<Window, { core: ExactRegionPool; ring: ExactRegionPool }>();
  const weightedStarts: { window: Window; y0: number }[] = [];
  for (const window of plan.data.windows.flat()) {
    if (!window.weighted) {
      continue;
    }
    weightedAccs.set(window, {
      core: { pixels: 0, effectiveWeight: 0n, referenceWeight: window.weighted.core.referenceWeight, mass: 0n },
      ring: { pixels: 0, effectiveWeight: 0n, referenceWeight: window.weighted.ring.referenceWeight, mass: 0n },
    });
    weightedStarts.push({ window, y0: Math.min(window.weighted.corePageBounds.y0, window.weighted.ringPageBounds.y0) });
  }
  weightedStarts.sort((a, b) => a.y0 - b.y0);

  const table = allocateTable(page.width, rows);
  const activeRect = new Set<RectAccumulator>();
  const activeWeighted = new Set<Window>();
  let rectNext = 0;
  let weightedNext = 0;

  const mergeSlice = (target: Pool, partial: Pool): void => {
    target.count += partial.count;
    target.sum += partial.sum;
  };

  for (let y0 = 0; y0 < page.height; y0 += rows) {
    const y1 = Math.min(page.height, y0 + rows);
    while (rectNext < rectStarts.length && rectStarts[rectNext].window.outer.y0 < y1) {
      activeRect.add(rectStarts[rectNext++]);
    }
    while (weightedNext < weightedStarts.length && weightedStarts[weightedNext].y0 < y1) {
      activeWeighted.add(weightedStarts[weightedNext].window);
      weightedNext++;
    }
    if (!activeRect.size && !activeWeighted.size) {
      continue;
    }
    populateTable(table, page, y0, y1);
    for (const acc of activeRect) {
      const sliceBox = (rect: { x0: number; x1: number; y0: number; y1: number }): Pool => {
        const start = Math.max(rect.y0, y0);
        const stop = Math.min(rect.y1, y1);
        if (start >= stop || rect.x0 >= rect.x1) {
          return { count: 0, sum: 0 };
        }
        return tableBox(table, { x0: rect.x0, x1: rect.x1, y0: start - y0, y1: stop - y0 });
      };
      mergeSlice(acc.outer, sliceBox(acc.window.outer));
      mergeSlice(acc.core, sliceBox(acc.window.core));
      if (acc.window.outer.y1 <= y1) {
        activeRect.delete(acc);
      }
    }
    for (const window of activeWeighted) {
      const acc = weightedAccs.get(window)!;
      const corePart = reduceRegion(page, window.weighted!.core, { slice: { y0, y1 } });
      const ringPart = reduceRegion(page, window.weighted!.ring, { slice: { y0, y1 } });
      acc.core.pixels += corePart.pixels;
      acc.core.effectiveWeight += corePart.effectiveWeight;
      acc.core.mass += corePart.mass;
      acc.ring.pixels += ringPart.pixels;
      acc.ring.effectiveWeight += ringPart.effectiveWeight;
      acc.ring.mass += ringPart.mass;
      const ends = Math.max(window.weighted!.corePageBounds.y1, window.weighted!.ringPageBounds.y1);
      if (ends <= y1) {
        activeWeighted.delete(window);
      }
    }
  }

  return layout.questions[index].choices.map((choice, position) => {
    const window = plan.data.windows[index][position];
    if (window.weighted) {
      const pools = weightedAccs.get(window)!;
      return weightedEvidence(choice.id, pools.core, pools.ring, window.weighted.core, window.weighted.ring);
    }
    const acc = rectAccs.get(window)!;
    return rectEvidenceFor(window, { core: acc.core, ring: { count: acc.outer.count - acc.core.count, sum: acc.outer.sum - acc.core.sum } }, choice.id);
  });
}

/** 页面中只要存在加权窗口，就由本模块按计划内核产出全部题目判读。 */
export function runMixedPage(layout: Layout, plan: PagePlan): PageResult {  const questions: QuestionResult[] = layout.questions.map((question, index) => {
    let choices: ChoiceEvidence[];
    switch (plan.kernel) {
      case "integral":
        choices = integralQuestionEvidence(layout, plan, index);
        break;
      case "striped":
        choices = stripedQuestionEvidence(layout, plan, index);
        break;
      case "sparse":
      default:
        choices = sparseQuestionEvidence(layout, plan, index);
        break;
    }
    return decide(question, layout.rule, choices);
  });
  return {
    id: plan.page.id,
    kernel: plan.kernel,
    scratchBytes: plan.scratchBytes,
    reservedVisits: plan.reservedVisits,
    pixelVisits: plan.reservedVisits,
    questions,
  };
}

/** 对单个加权窗口做一次精确稀疏归约，返回核心与背景的 BigInt 精确池。 */
export function weightedWindowPools(
  page: Page,
  window: Window,
  options: { qCache?: ReturnType<typeof buildQCache>; slice?: { y0: number; y1: number } } = {},
): { core: ExactRegionPool; ring: ExactRegionPool } {
  if (!window.weighted) {
    throw new Error("weightedWindowPools 只接受加权窗口");
  }
  return {
    core: reduceRegion(page, window.weighted.core, options),
    ring: reduceRegion(page, window.weighted.ring, options),
  };
}

/** weightedWindowPools 的短名别名。 */
export const weightedPool = weightedWindowPools;
