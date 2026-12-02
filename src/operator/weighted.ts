/**
 * 加权模板能力的统一门面：权重模板模型、精确 BigInt 归约、多路径执行、
 * 取证反查与模板影响核对。新代码可直接从本模块导入。
 */
export * from "./weights.js";
export { planWeightedStripes, runMixedPage, weightedWindowPools, weightedPool } from "./weightedRun.js";
export { buildQuestionTrace } from "./trace.js";
export { buildQuestionTrace as traceQuestion } from "./trace.js";
export { buildQuestionTrace as buildTrace } from "./trace.js";
export { analyzeTemplateImpact } from "./impact.js";
export { analyzeTemplateImpact as analyzeTemplateChange } from "./impact.js";
export { analyzeTemplateImpact as checkTemplateImpact } from "./impact.js";
export { evaluateDeviceConditions } from "./devices.js";
export type { DeviceBudget, DeviceCondition, KernelCondition } from "./devices.js";
