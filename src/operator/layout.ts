import { digest, id, integer, list, object, real, reject, unique } from "../contract.js";
import { readPlacement, readWeightTemplate, resolveRegion } from "./weights.js";
import type { WeightedPlacement, WeightTemplateDef } from "./weights.js";

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface WeightedChoice {
  core: WeightedPlacement;
  ring: WeightedPlacement;
}

export interface Choice {
  id: string;
  /** 矩形版式的核心半开矩形；加权版式中为核心模板网格的外接边界。 */
  core: Rect;
  /** 矩形版式的背景环扩展宽度；加权版式为 0（环由独立权重模板给出）。 */
  border: number;
  /** 异形答题格的离散权重模板引用；缺省即旧矩形版式。 */
  weighted?: WeightedChoice;
}

export interface Question {
  id: string;
  maxMarks: number;
  choices: Choice[];
}

export interface Rule {
  minCoverage: number;
  clearBelow: number;
  markAbove: number;
  singleMargin: number;
}

export interface Layout {
  id: string;
  revision: number;
  width: number;
  height: number;
  maxShift: number;
  rule: Rule;
  /** 排版端随版式提交的离散权重模板；旧矩形版式为空数组。 */
  templates: WeightTemplateDef[];
  questions: Question[];
}

export interface LayoutRef {
  id: string;
  revision: number;
}

export interface Page {
  id: string;
  width: number;
  height: number;
  dx: number;
  dy: number;
  logits: (number | null)[];
}

export const MAX_PIXELS = 262_144;
export const MAX_BATCH_PIXELS = 1_048_576;
export const MAX_SHIFT = 32;

export function area(rect: Rect): number {
  return (rect.x1 - rect.x0) * (rect.y1 - rect.y0);
}

export function expand(core: Rect, border: number): Rect {
  return {
    x0: core.x0 - border,
    y0: core.y0 - border,
    x1: core.x1 + border,
    y1: core.y1 + border,
  };
}

function intersect(a: Rect, b: Rect): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

function rectangle(value: unknown, path: string, width: number, height: number): Rect {
  const row = object(value, path, ["x0", "y0", "x1", "y1"]);
  const x0 = integer(row.x0, path + ".x0", 0, width - 1);
  const y0 = integer(row.y0, path + ".y0", 0, height - 1);
  return {
    x0,
    y0,
    x1: integer(row.x1, path + ".x1", x0 + 1, width),
    y1: integer(row.y1, path + ".y1", y0 + 1, height),
  };
}

function rule(value: unknown): Rule {
  const row = object(value, "rule", ["minCoverage", "clearBelow", "markAbove", "singleMargin"]);
  const result = {
    minCoverage: real(row.minCoverage, "rule.minCoverage", 0.05, 1),
    clearBelow: real(row.clearBelow, "rule.clearBelow", 0, 1),
    markAbove: real(row.markAbove, "rule.markAbove", 0, 1),
    singleMargin: real(row.singleMargin, "rule.singleMargin", 0, 1),
  };
  if (result.markAbove - result.clearBelow < 0.000002) {
    reject("清空阈值和标记阈值至少相隔 0.000002");
  }
  return result;
}

/** 枚举矩形区域内的参考像素索引（行优先）。 */
function rectPixels(rect: Rect, width: number): number[] {
  const indices: number[] = [];
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      indices.push(y * width + x);
    }
  }
  return indices;
}

interface RegionFootprint {
  /** 正权重像素索引集合。 */
  pixels: Set<number>;
  bounds: Rect;
}

/**
 * 版式窗口不变量：
 * 1. 每个背景区域（矩形环或权重模板环）的完整参考窗口必须留在画布内；
 * 2. 任何背景的正权重像素都不得落在任何选项的核心正权重像素上
 *    （同一选项的核心与背景也不得互相借值）；
 * 3. 不同选项的核心正权重像素不得重叠；
 * 4. 相邻背景环允许交叠，重叠像素在归约时按各自权重分别计算。
 * 纯矩形版式沿用矩形几何的 O(选项²) 检查，保持既有错误信息与性能。
 */
function validateWindows(questions: Question[], width: number, height: number, templates: WeightTemplateDef[]): void {
  const templateMap = new Map(templates.map(template => [template.id, template]));
  const choices = questions.flatMap(question => question.choices);
  const weighted = choices.some(choice => choice.weighted !== undefined);

  if (!weighted) {
    for (let i = 0; i < choices.length; i++) {
      const outer = expand(choices[i].core, choices[i].border);
      if (outer.x0 < 0 || outer.y0 < 0 || outer.x1 > width || outer.y1 > height) {
        reject("参考版式中每个标记的背景环应完整位于画布内");
      }
      for (let j = 0; j < choices.length; j++) {
        if (i !== j && intersect(outer, choices[j].core)) {
          reject("标记窗口不能把其他选项的核心当成背景");
        }
      }
    }
    return;
  }

  const canvasPixels = width * height;
  const coreOwner = new Int32Array(canvasPixels).fill(-1);
  const coreFootprints: RegionFootprint[] = [];
  const ringFootprints: { choice: Choice; footprint: RegionFootprint; label: string }[] = [];

  const weightedFootprint = (choice: Choice, kind: "core" | "ring"): RegionFootprint => {
    const placement = choice.weighted![kind];
    const region = resolveRegion(choice.id, kind, placement, templateMap);
    const pixels = new Set<number>();
    let x0 = width;
    let y0 = height;
    let x1 = 0;
    let y1 = 0;
    for (const cell of region.cells) {
      const index = cell.ry * width + cell.rx;
      if (index < 0 || index >= canvasPixels) {
        reject(`加权窗口 ${choice.id}.${kind} 的平移坐标越出参考画布`);
      }
      pixels.add(index);
      x0 = Math.min(x0, cell.rx);
      y0 = Math.min(y0, cell.ry);
      x1 = Math.max(x1, cell.rx + 1);
      y1 = Math.max(y1, cell.ry + 1);
    }
    if (region.cells.length === 0) {
      // 全零模板/补丁：窗口边界取模板平移网格，仍须在画布内（解析阶段已保证）。
      const def = templateMap.get(placement.template)!;
      x0 = placement.x;
      y0 = placement.y;
      x1 = placement.x + def.width;
      y1 = placement.y + def.height;
    }
    return { pixels, bounds: { x0, y0, x1, y1 } };
  };

  const rectangleFootprint = (rect: Rect): RegionFootprint => ({
    pixels: new Set(rectPixels(rect, width)),
    bounds: rect,
  });

  for (const choice of choices) {
    if (choice.weighted) {
      const core = weightedFootprint(choice, "core");
      const ring = weightedFootprint(choice, "ring");
      const corePlacement = choice.weighted.core;
      const ringPlacement = choice.weighted.ring;
      const coreDef = templateMap.get(corePlacement.template)!;
      const ringDef = templateMap.get(ringPlacement.template)!;
      if (corePlacement.x < 0 || corePlacement.y < 0
          || corePlacement.x + coreDef.width > width || corePlacement.y + coreDef.height > height
          || ringPlacement.x < 0 || ringPlacement.y < 0
          || ringPlacement.x + ringDef.width > width || ringPlacement.y + ringDef.height > height) {
        reject("参考版式中每个标记的背景环应完整位于画布内");
      }
      coreFootprints.push(core);
      ringFootprints.push({ choice, footprint: ring, label: `${choice.id} 的背景模板` });
    } else {
      const outer = expand(choice.core, choice.border);
      if (outer.x0 < 0 || outer.y0 < 0 || outer.x1 > width || outer.y1 > height) {
        reject("参考版式中每个标记的背景环应完整位于画布内");
      }
      coreFootprints.push(rectangleFootprint(choice.core));
      const ringPixels = new Set(rectPixels(outer, width).filter(index => {
        const x = index % width;
        const y = Math.floor(index / width);
        return !(x >= choice.core.x0 && x < choice.core.x1 && y >= choice.core.y0 && y < choice.core.y1);
      }));
      ringFootprints.push({ choice, footprint: { pixels: ringPixels, bounds: outer }, label: `${choice.id} 的背景环` });
    }
  }

  // 核心之间不得重叠。
  for (let owner = 0; owner < coreFootprints.length; owner++) {
    for (const index of coreFootprints[owner].pixels) {
      if (coreOwner[index] !== -1) {
        reject("不同选项的核心权重区域不得重叠");
      }
      coreOwner[index] = owner;
    }
  }
  // 背景不得借用任何核心的值。
  for (const entry of ringFootprints) {
    for (const index of entry.footprint.pixels) {
      if (coreOwner[index] !== -1) {
        reject("标记窗口不能把其他选项的核心当成背景");
      }
    }
  }
}

function normalizeOverrideInput(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const row = value as Record<string, unknown>;
  return {
    x: row.x ?? row.gx ?? row.col,
    y: row.y ?? row.gy ?? row.row,
    weight: row.weight ?? row.w ?? row.value,
  };
}

function normalizePlacementInput(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const row = value as Record<string, unknown>;
  const overrides = row.overrides ?? row.patches ?? row.weightOverrides;
  return {
    template: row.template ?? row.templateId ?? row.templateRef ?? row.id,
    x: row.x ?? row.ox ?? row.offsetX ?? 0,
    y: row.y ?? row.oy ?? row.offsetY ?? 0,
    overrides: Array.isArray(overrides) ? overrides.map(normalizeOverrideInput) : [],
  };
}

function normalizeTemplateInput(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const row = value as Record<string, unknown>;
  return {
    id: row.id ?? row.templateId,
    revision: row.revision ?? 1,
    width: row.width ?? row.w,
    height: row.height ?? row.h,
    weights: row.weights ?? row.weight ?? row.cells,
  };
}

/**
 * 兼容排版端可能使用的等价报文形态：templates/weightTemplates、
 * weighted.{core,ring} 与 coreTemplate/ringTemplate、templateId、patches 等。
 * 规范化后仍走同一套严格校验，不改变任何判读语义。
 */
export function normalizeLayoutInput(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const row = value as Record<string, unknown>;
  const normalized: Record<string, unknown> = { ...row };
  delete normalized.weightTemplates;
  delete normalized.weight_templates;
  const templates = row.templates ?? row.weightTemplates ?? row.weight_templates;
  if (templates !== undefined) {
    normalized.templates = Array.isArray(templates) ? templates.map(normalizeTemplateInput) : templates;
  }
  if (Array.isArray(row.questions)) {
    normalized.questions = row.questions.map(questionValue => {
      if (!questionValue || typeof questionValue !== "object" || Array.isArray(questionValue)) {
        return questionValue;
      }
      const question = questionValue as Record<string, unknown>;
      if (!Array.isArray(question.choices)) {
        return question;
      }
      return {
        ...question,
        choices: question.choices.map(choiceValue => {
          if (!choiceValue || typeof choiceValue !== "object" || Array.isArray(choiceValue)) {
            return choiceValue;
          }
          const choice = choiceValue as Record<string, unknown>;
          if (choice.weighted !== undefined) {
            if (choice.weighted && typeof choice.weighted === "object") {
              const weighted = choice.weighted as Record<string, unknown>;
              return {
                ...choice,
                weighted: {
                  core: normalizePlacementInput(weighted.core),
                  ring: normalizePlacementInput(weighted.ring ?? weighted.background),
                },
              };
            }
            return choice;
          }
          if (choice.coreTemplate !== undefined || choice.ringTemplate !== undefined
              || choice.backgroundTemplate !== undefined) {
            const { coreTemplate, ringTemplate, backgroundTemplate, ...rest } = choice;
            return {
              ...rest,
              weighted: {
                core: normalizePlacementInput(coreTemplate),
                ring: normalizePlacementInput(ringTemplate ?? backgroundTemplate),
              },
            };
          }
          return choice;
        }),
      };
    });
  }
  return normalized;
}

export function readLayout(value: unknown): Layout {
  const normalizedInput = normalizeLayoutInput(value);
  const row = object(normalizedInput, "layout", [
    "id", "revision", "width", "height", "maxShift", "rule", "templates", "questions",
  ]);
  const width = integer(row.width, "layout.width", 3, 1024);
  const height = integer(row.height, "layout.height", 3, 1024);
  if (width * height > MAX_PIXELS) {
    reject("参考画布像素数超过上限");
  }
  const templates = row.templates === undefined
    ? []
    : list(row.templates, "layout.templates", 0, 64).map((item, index) => readWeightTemplate(item, `templates[${index}]`));
  const templateIds = new Set<string>();
  for (const template of templates) {
    if (templateIds.has(template.id)) {
      reject(`layout.templates 重复模板标识 ${template.id}`);
    }
    templateIds.add(template.id);
  }
  const templateMap = new Map(templates.map(template => [template.id, template]));
  const questions = list(row.questions, "layout.questions", 1, 64).map((item, index) => {
    const path = `questions[${index}]`;
    const entry = object(item, path, ["id", "maxMarks", "choices"]);
    const choices = list(entry.choices, path + ".choices", 2, 16).map((item, position) => {
      const field = `${path}.choices[${position}]`;
      const choice = object(item, field, ["id", "core", "border", "weighted"]);
      const idValue = id(choice.id, field + ".id");
      if (choice.weighted !== undefined) {
        const weightedRow = object(choice.weighted, field + ".weighted", ["core", "ring"]);
        const core = readPlacement(weightedRow.core, field + ".weighted.core", templateMap, width, height);
        const ring = readPlacement(weightedRow.ring, field + ".weighted.ring", templateMap, width, height);
        const coreTemplate = templateMap.get(core.template)!;
        // 加权选项的 core 矩形仅用于几何外接与旧路径规划；真正归约走权重模板。
        return {
          id: idValue,
          core: { x0: core.x, y0: core.y, x1: core.x + coreTemplate.width, y1: core.y + coreTemplate.height },
          border: 0,
          weighted: { core, ring },
        } satisfies Choice;
      }
      return {
        id: idValue,
        core: rectangle(choice.core, field + ".core", width, height),
        border: integer(choice.border, field + ".border", 1, 16),
      } satisfies Choice;
    });
    unique(choices, choice => choice.id, path + ".choices");
    return {
      id: id(entry.id, path + ".id"),
      maxMarks: integer(entry.maxMarks, path + ".maxMarks", 1, choices.length),
      choices,
    };
  });
  unique(questions, question => question.id, "layout.questions");
  validateWindows(questions, width, height, templates);
  return {
    id: id(row.id, "layout.id"),
    revision: integer(row.revision, "layout.revision", 1, 2_147_483_647),
    width,
    height,
    maxShift: integer(row.maxShift, "layout.maxShift", 0, MAX_SHIFT),
    rule: rule(row.rule),
    templates,
    questions,
  };
}

export function readRef(value: unknown): LayoutRef {
  const row = object(value, "layoutRef", ["id", "revision"]);
  return {
    id: id(row.id, "layoutRef.id"),
    revision: integer(row.revision, "layoutRef.revision", 1, 2_147_483_647),
  };
}

export function layoutKey(ref: LayoutRef): string {
  return `${ref.id}:${ref.revision}`;
}

export function readPage(value: unknown, path: string): Page {
  const row = object(value, path, ["id", "width", "height", "dx", "dy", "logits"]);
  const width = integer(row.width, path + ".width", 1, 1024);
  const height = integer(row.height, path + ".height", 1, 1024);
  const size = width * height;
  if (size > MAX_PIXELS) {
    reject(`${path} 像素数超过上限`);
  }
  const logits = list(row.logits, path + ".logits", size, size).map((sample, index) => (
    sample === null ? null : Math.fround(real(sample, `${path}.logits[${index}]`, -32, 32))
  ));
  return {
    id: id(row.id, path + ".id"),
    width,
    height,
    dx: integer(row.dx, path + ".dx", -MAX_SHIFT, MAX_SHIFT),
    dy: integer(row.dy, path + ".dy", -MAX_SHIFT, MAX_SHIFT),
    logits,
  };
}

export function checkAlignment(layout: Layout, page: Page): void {
  if (Math.abs(page.dx) > layout.maxShift || Math.abs(page.dy) > layout.maxShift) {
    reject(`页面 ${page.id} 偏移量超出版式允许范围`);
  }
}

export function pageEvidenceKey(page: Page): string {
  // 同一份张量改名后仍是同一份准入证据。
  return digest({
    width: page.width,
    height: page.height,
    dx: page.dx,
    dy: page.dy,
    logits: page.logits,
  });
}
