import { digest, id as contractId, integer as contractInteger, list as contractList, object as contractObject, reject as contractReject } from "../contract.js";
import { MAX_PIXELS } from "./layout.js";
import type { Page } from "./layout.js";
import { PROBABILITY_SCALE, probabilityUnits } from "./kernels.js";

/**
 * 异形答题格的离散权重模板。
 *
 * 权重由排版端按 16 位无符号整数给出：0 表示参考域里有意留白，
 * 非零权重表示该参考像素参与区域归约的程度。模板以行优先的一维数组传输，
 * 索引为 y * width + x。
 */
export const WEIGHT_MIN = 0;
export const WEIGHT_MAX = 65_535;
export const WEIGHT_SCALE = 1;

export interface WeightTemplateDef {
  id: string;
  revision: number;
  width: number;
  height: number;
  weights: number[];
}

/** 实例级像素权重补丁，坐标相对于模板网格左上角。weight 为 0 表示该实例在此处有意留白。 */
export interface WeightOverride {
  x: number;
  y: number;
  weight: number;
}

/** 一个区域对共用模板的一次平移引用。 */
export interface WeightedPlacement {
  template: string;
  x: number;
  y: number;
  /** 实例级像素权重补丁；缺省表示完全使用模板权重。 */
  overrides?: WeightOverride[];
}

export interface TemplateFingerprint {
  id: string;
  revision: number;
  width: number;
  height: number;
  fingerprint: string;
  weightSum: string;
  nonzeroCells: number;
}

export interface TemplateCell {
  gx: number;
  gy: number;
  index: number;
  weight: number;
}

/** 已展开的共用模板：单元格清单只构建一次，被所有平移实例与执行路径复用。 */
export interface ResolvedTemplate {
  id: string;
  revision: number;
  width: number;
  height: number;
  weights: Uint16Array;
  fingerprint: string;
  weightSum: bigint;
  nonzeroCells: number;
  cells: TemplateCell[];
}

/** 一次具体的核心/背景区域实例（模板 + 平移 + 实例补丁）。 */
export interface ResolvedRegion {
  choiceId: string;
  region: WeightedRegionKind;
  template: ResolvedTemplate;
  originX: number;
  originY: number;
  /** 网格单元索引 -> 实例权重（覆盖模板权重，允许为 0）。 */
  overrides: ReadonlyMap<number, number>;
  /** 实例在参考域中的全部非零单元格（已应用补丁）。 */
  cells: RegionCell[];
  /** 参考权重和（覆盖率分母，不受裁剪或掩码影响）。 */
  referenceWeight: bigint;
  /** 模板网格单元格总数（含零权重）。 */
  gridCells: number;
}

export type WeightedRegionKind = "core" | "ring";

export interface RegionCell {
  gx: number;
  gy: number;
  index: number;
  /** 参考画布坐标。 */
  rx: number;
  ry: number;
  weight: number;
}

/** 加权归约的精确整数结果。mass = Σ 有效权重 × 概率整数单位，可能超过 Number 安全整数。 */
export interface ExactRegionPool {
  /** 实际参与归约的像素数（权重为正且页面可观测）。 */
  pixels: number;
  /** 有效权重和（覆盖率分子）。 */
  effectiveWeight: bigint;
  /** 参考权重和（覆盖率分母）。 */
  referenceWeight: bigint;
  /** 精确概率质量 Σ w * q。 */
  mass: bigint;
}

export interface QCache {
  /** 每个页面像素的概率整数单位；MISSING_Q 表示显式缺测。 */
  q: Uint32Array;
  missing: Uint8Array;
  width: number;
  height: number;
}

export const MISSING_Q = 0xffff_ffff;

export function readWeightTemplate(value: unknown, path: string): WeightTemplateDef {
  const row = contractObject(value, path, ["id", "revision", "width", "height", "weights"]);
  const width = contractInteger(row.width, `${path}.width`, 1, 1024);
  const height = contractInteger(row.height, `${path}.height`, 1, 1024);
  if (width * height > MAX_PIXELS) {
    contractReject(`${path} 模板像素数超过上限`);
  }
  const weights = contractList(row.weights, `${path}.weights`, width * height, width * height).map((item, index) => (
    contractInteger(item, `${path}.weights[${index}]`, WEIGHT_MIN, WEIGHT_MAX)
  ));
  return {
    id: contractId(row.id, `${path}.id`),
    revision: contractInteger(row.revision, `${path}.revision`, 1, 2_147_483_647),
    width,
    height,
    weights,
  };
}

export function readOverride(value: unknown, path: string, template: WeightTemplateDef): WeightOverride {
  const row = contractObject(value, path, ["x", "y", "weight"]);
  const x = contractInteger(row.x, `${path}.x`, 0, template.width - 1);
  const y = contractInteger(row.y, `${path}.y`, 0, template.height - 1);
  const weight = contractInteger(row.weight, `${path}.weight`, WEIGHT_MIN, WEIGHT_MAX);
  return { x, y, weight };
}

export function readPlacement(
  value: unknown,
  path: string,
  templates: ReadonlyMap<string, WeightTemplateDef>,
  canvasWidth: number,
  canvasHeight: number,
): WeightedPlacement {
  const row = contractObject(value, path, ["template", "x", "y", "overrides"]);
  const templateId = contractId(row.template, `${path}.template`);
  const template = templates.get(templateId);
  if (!template) {
    contractReject(`${path}.template 引用了未登记的权重模板 ${templateId}`);
  }
  const x = contractInteger(row.x, `${path}.x`, 0, canvasWidth - 1);
  const y = contractInteger(row.y, `${path}.y`, 0, canvasHeight - 1);
  if (x + template.width > canvasWidth || y + template.height > canvasHeight) {
    contractReject(`${path} 的权重模板平移窗口超出参考画布`);
  }
  const overridesInput = row.overrides === undefined ? [] : contractList(row.overrides, `${path}.overrides`, 0, template.width * template.height);
  const seen = new Set<number>();
  const overrides = overridesInput.map((item, index) => {
    const override = readOverride(item, `${path}.overrides[${index}]`, template);
    const cellIndex = override.y * template.width + override.x;
    if (seen.has(cellIndex)) {
      contractReject(`${path}.overrides 对模板像素 (${override.x},${override.y}) 重复配权`);
    }
    seen.add(cellIndex);
    return override;
  });
  return { template: templateId, x, y, overrides };
}

export function templateFingerprint(def: Pick<WeightTemplateDef, "id" | "revision" | "width" | "height" | "weights">): string {
  return digest({
    id: def.id,
    revision: def.revision,
    width: def.width,
    height: def.height,
    weights: def.weights,
  });
}

export function templateContentFingerprint(def: Pick<WeightTemplateDef, "width" | "height" | "weights">): string {
  return digest({ width: def.width, height: def.height, weights: def.weights });
}

/** 展开模板单元格清单并计算精确权重和；同一模板内容在进程内只展开一次。 */
const templateCache = new WeakMap<object, Map<string, ResolvedTemplate>>();

export function resolveTemplate(def: WeightTemplateDef, cacheKey?: object): ResolvedTemplate {
  const key = `${def.id}#${def.revision}#${templateContentFingerprint(def)}`;
  if (cacheKey) {
    let cache = templateCache.get(cacheKey);
    if (!cache) {
      cache = new Map();
      templateCache.set(cacheKey, cache);
    }
    const cached = cache.get(key);
    if (cached) {
      return cached;
    }
  }
  const weights = new Uint16Array(def.weights.length);
  const cells: TemplateCell[] = [];
  let weightSum = 0n;
  let nonzeroCells = 0;
  for (let index = 0; index < def.weights.length; index++) {
    const weight = def.weights[index];
    weights[index] = weight;
    if (weight > 0) {
      const gx = index % def.width;
      const gy = Math.floor(index / def.width);
      cells.push({ gx, gy, index, weight });
      weightSum += BigInt(weight);
      nonzeroCells++;
    }
  }
  const resolved: ResolvedTemplate = {
    id: def.id,
    revision: def.revision,
    width: def.width,
    height: def.height,
    weights,
    fingerprint: templateFingerprint(def),
    weightSum,
    nonzeroCells,
    cells,
  };
  if (cacheKey) {
    templateCache.get(cacheKey)!.set(key, resolved);
  }
  return resolved;
}

/**
 * 解析一个区域实例。overrides 以网格索引覆盖模板权重；补丁权重为 0 时该单元格
 * 在本实例中视为有意留白，不会进入遍历清单。
 */
export function resolveRegion(
  choiceId: string,
  region: WeightedRegionKind,
  placement: WeightedPlacement,
  defs: ReadonlyMap<string, WeightTemplateDef>,
  cacheKey?: object,
): ResolvedRegion {
  const def = defs.get(placement.template);
  if (!def) {
    throw new Error(`缺少权重模板 ${placement.template}`);
  }
  const template = resolveTemplate(def, cacheKey);
  const overrides = new Map<number, number>();
  for (const override of placement.overrides ?? []) {
    overrides.set(override.y * template.width + override.x, override.weight);
  }
  const cells: RegionCell[] = [];
  let referenceWeight = 0n;
  for (let index = 0; index < template.weights.length; index++) {
    const baseWeight = template.weights[index];
    const weight = overrides.has(index) ? overrides.get(index)! : baseWeight;
    referenceWeight += BigInt(weight);
    if (weight > 0) {
      const gx = index % template.width;
      const gy = Math.floor(index / template.width);
      cells.push({
        gx,
        gy,
        index,
        rx: placement.x + gx,
        ry: placement.y + gy,
        weight,
      });
    }
  }
  return {
    choiceId,
    region,
    template,
    originX: placement.x,
    originY: placement.y,
    overrides,
    cells,
    referenceWeight,
    gridCells: template.width * template.height,
  };
}

/** 构建整页概率整数单位缓存；缺测像素记为 MISSING_Q。 */
export function buildQCache(page: Page): QCache {
  const q = new Uint32Array(page.width * page.height);
  const missing = new Uint8Array(page.width * page.height);
  for (let index = 0; index < page.logits.length; index++) {
    const logit = page.logits[index];
    if (logit === null) {
      q[index] = MISSING_Q;
      missing[index] = 1;
    } else {
      q[index] = probabilityUnits(logit);
    }
  }
  return { q, missing, width: page.width, height: page.height };
}

export interface SliceRange {
  /** 页面行范围（含起、不含止）。 */
  y0: number;
  y1: number;
}

/**
 * 区域归约的唯一逐单元格实现，三条执行路径共用，保证掩码、边界与权重语义
 * 不会因选择更快路径而被跳过。rowSlice 用于条带路径；qCache 用于整页/条带复用。
 */
export function reduceRegion(
  page: Page,
  region: ResolvedRegion,
  options: { qCache?: QCache; slice?: SliceRange } = {},
): ExactRegionPool {
  const { qCache, slice } = options;
  const width = page.width;
  let pixels = 0;
  let effectiveWeight = 0n;
  let mass = 0n;
  for (const cell of region.cells) {
    const px = cell.rx + page.dx;
    const py = cell.ry + page.dy;
    if (px < 0 || px >= width || py < 0 || py >= page.height) {
      continue;
    }
    if (slice && (py < slice.y0 || py >= slice.y1)) {
      continue;
    }
    const index = py * width + px;
    let q: number;
    if (qCache) {
      if (qCache.missing[index]) {
        continue;
      }
      q = qCache.q[index];
    } else {
      const logit = page.logits[index];
      if (logit === null) {
        continue;
      }
      q = probabilityUnits(logit);
    }
    pixels++;
    effectiveWeight += BigInt(cell.weight);
    mass += BigInt(cell.weight) * BigInt(q);
  }
  return { pixels, effectiveWeight, referenceWeight: region.referenceWeight, mass };
}

export function addPool(target: ExactRegionPool, part: ExactRegionPool): void {
  target.pixels += part.pixels;
  target.effectiveWeight += part.effectiveWeight;
  target.mass += part.mass;
  // referenceWeight 是区域不变量，切片合并时保持首次值。
}

/** 精确加权均值（概率，0..1）的有理数表示：mass / (effectiveWeight * SCALE)。 */
export function weightedMeanRatio(pool: ExactRegionPool): { numerator: bigint; denominator: bigint } | null {
  if (pool.effectiveWeight === 0n) {
    return null;
  }
  return {
    numerator: pool.mass,
    denominator: pool.effectiveWeight * BigInt(PROBABILITY_SCALE),
  };
}

/** 把精确有理数近似为 Number（仅用于展示；判读分数使用 exactRoundedScore）。 */
export function ratioToNumber(ratio: { numerator: bigint; denominator: bigint }): number {
  // 分子可能超过安全整数；先按 BigInt 比值缩放到 1e12 量级再转 Number。
  const scale = 1_000_000_000_000n;
  const scaled = (ratio.numerator * scale) / ratio.denominator;
  return Number(scaled) / 1e12;
}

/**
 * 按既有 roundScore 契约（非负、四舍五入到小数点后六位，半数向上）计算精确分数，
 * 返回百万分位整数与可直接进入判读的 Number。全程 BigInt，不经过近似累加。
 */
export function exactRoundedScore6(numerator: bigint, denominator: bigint): { units: bigint; score: number } {
  if (numerator <= 0n) {
    return { units: 0n, score: 0 };
  }
  const scaled = numerator * 1_000_000n;
  const quotient = scaled / denominator;
  const remainder = scaled % denominator;
  const units = remainder * 2n >= denominator ? quotient + 1n : quotient;
  return { units, score: Number(units) / 1_000_000 };
}

/** 核心均值减背景均值、负值置零后的六位精确分数。 */
export function exactChoiceScore(core: ExactRegionPool, ring: ExactRegionPool): number | null {
  const coreRatio = weightedMeanRatio(core);
  const ringRatio = weightedMeanRatio(ring);
  if (!coreRatio || !ringRatio) {
    return null;
  }
  // mc - mr = (massC*wR - massR*wC) / (wC*S*wR)
  const numerator = core.mass * ring.effectiveWeight - ring.mass * core.effectiveWeight;
  const denominator = core.effectiveWeight * BigInt(PROBABILITY_SCALE) * ring.effectiveWeight;
  if (numerator <= 0n) {
    return 0;
  }
  return exactRoundedScore6(numerator, denominator).score;
}

/**
 * 精确比较 weight/referenceWeight 与阈值（阈值是 JSON 解析出的 IEEE 双精度数）。
 * 返回 true 表示覆盖率达到阈值（ratio >= threshold），在恰好相等时不依赖浮点除法。
 */
export function coverageMeets(weight: bigint, referenceWeight: bigint, threshold: number): boolean {
  if (referenceWeight === 0n) {
    // 参考权重全为 0 的区域没有可覆盖的权重；按现有空区域语义视为覆盖不足。
    return false;
  }
  const ratio = doubleToExactRatio(threshold);
  // weight / referenceWeight >= n/d  <=>  weight * d >= referenceWeight * n
  return weight * ratio.denominator >= referenceWeight * ratio.numerator;
}

export function doubleToExactRatio(value: number): { numerator: bigint; denominator: bigint } {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat64(0, value, true);
  const bits = view.getBigUint64(0, true);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const mantissa = bits & ((1n << 52n) - 1n);
  if (exponent === 0) {
    // 次正规数：value = mantissa / 2^52 * 2^-1022
    return { numerator: mantissa, denominator: 1n << (52n + 1022n) };
  }
  const significand = mantissa | (1n << 52n);
  const power = BigInt(exponent - 1023);
  if (power >= 0n) {
    return { numerator: significand * (1n << power), denominator: 1n << 52n };
  }
  return { numerator: significand, denominator: 1n << (52n - power) };
}

/** 权重和的安全 Number 表示（参考权重上限约 262144*65535 < 2^53）。 */
export function weightToNumber(value: bigint): number {
  return Number(value);
}

/** BigInt 序列化为 JSON 安全的十进制字符串。 */
export function bigDecimal(value: bigint): string {
  return value.toString(10);
}
