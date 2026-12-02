/**
 * 取证反查兼容入口：实际实现位于 ./trace.js。
 * 提供 buildQuestionTrace 及其常见别名。
 */
export {
  buildQuestionTrace,
} from "./trace.js";
export { buildQuestionTrace as traceQuestion } from "./trace.js";
export { buildQuestionTrace as buildTrace } from "./trace.js";
export { buildQuestionTrace as forensicTrace } from "./trace.js";
export type {
  QuestionTrace,
  TraceRegion,
  TraceCell,
  TracePixel,
  PixelContribution,
  MissingCell,
  ZeroWeightCell,
  CellStatus,
} from "./trace.js";
