import { ContractError } from "../contract.js";
import { planPages } from "./execute.js";
import type { Budget, KernelRequest } from "./execute.js";
import type { Layout, Page } from "./layout.js";

export interface DeviceBudget extends Budget {
  id: string;
}

export interface KernelConditionPage {
  page: string;
  kernel: string;
  workUnits: number;
  scratchBytes: number;
}

export interface KernelCondition {
  requested: KernelRequest;
  available: boolean;
  reason: string | null;
  totalWorkUnits: number | null;
  peakScratchBytes: number | null;
  pages: KernelConditionPage[];
}

export interface DeviceCondition {
  id: string;
  budget: Budget;
  kernels: KernelCondition[];
}

export const DEFAULT_DEVICE_ID = "default";

export function normalizeDevices(value: unknown, fallback: Budget): DeviceBudget[] {
  if (value === undefined) {
    return [{ id: DEFAULT_DEVICE_ID, ...fallback }];
  }
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) {
    throw new ContractError("invalid_input", "devices 应为 1 至 4 个设备预算", 422);
  }
  const seen = new Set<string>();
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ContractError("invalid_input", `devices[${index}] 应为对象`, 422);
    }
    const row = item as Record<string, unknown>;
    const id = typeof row.id === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(row.id)
      ? row.id
      : `device-${index + 1}`;
    if (seen.has(id)) {
      throw new ContractError("invalid_input", `devices 设备标识重复 ${id}`, 422);
    }
    seen.add(id);
    const scratchBytes = typeof row.scratchBytes === "number" && Number.isInteger(row.scratchBytes)
      && row.scratchBytes >= 0 && row.scratchBytes <= 64 * 1024 * 1024
      ? row.scratchBytes : fallback.scratchBytes;
    const visits = typeof row.visits === "number" && Number.isInteger(row.visits)
      && row.visits >= 1 && row.visits <= 16_000_000
      ? row.visits : fallback.visits;
    return { id, scratchBytes, visits };
  });
}

/**
 * 在同一批（可同时含稀疏页与密集页）上比较各设备对四条内核请求的可执行条件。
 * 只做规划与成本核算，不执行判读；预算按整批累计接纳，与正式路径同一套规则。
 */
export function evaluateDeviceConditions(
  layout: Layout,
  pages: readonly Page[],
  devices: readonly DeviceBudget[],
  kernels: readonly KernelRequest[] = ["sparse", "integral", "striped", "auto"],
): DeviceCondition[] {
  return devices.map(device => {
    const conditions = kernels.map(requested => {
      try {
        const plans = planPages(layout, [...pages], requested, { scratchBytes: device.scratchBytes, visits: device.visits });
        let totalWorkUnits = 0;
        let peakScratchBytes = 0;
        const pageRows: KernelConditionPage[] = [];
        for (const plan of plans) {
          totalWorkUnits += plan.reservedVisits;
          peakScratchBytes = Math.max(peakScratchBytes, plan.scratchBytes);
          pageRows.push({
            page: plan.page.id,
            kernel: plan.kernel,
            workUnits: plan.reservedVisits,
            scratchBytes: plan.scratchBytes,
          });
        }
        return {
          requested,
          available: true,
          reason: null,
          totalWorkUnits,
          peakScratchBytes,
          pages: pageRows,
        } satisfies KernelCondition;
      } catch (error) {
        if (error instanceof ContractError && error.code === "operator_budget") {
          return {
            requested,
            available: false,
            reason: error.message,
            totalWorkUnits: null,
            peakScratchBytes: null,
            pages: [],
          } satisfies KernelCondition;
        }
        throw error;
      }
    });
    return { id: device.id, budget: { scratchBytes: device.scratchBytes, visits: device.visits }, kernels: conditions };
  });
}
