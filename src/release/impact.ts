/**
 * 模板影响核对的发布层兼容入口：实际算子实现位于 ../operator/impact.js。
 */
export { analyzeTemplateImpact } from "../operator/impact.js";
export { analyzeTemplateImpact as analyzeTemplateChange } from "../operator/impact.js";
export { analyzeTemplateImpact as checkTemplateImpact } from "../operator/impact.js";
export type { ImpactReport, ImpactInstance, ImpactPageResult, ImpactQuestionEffect, CellChange, RegionStats } from "../operator/impact.js";
