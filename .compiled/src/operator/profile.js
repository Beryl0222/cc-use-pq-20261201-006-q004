import { ContractError, digest } from "../contract.js";
import { planPages, runPage } from "./execute.js";
import { evaluateDeviceConditions } from "./devices.js";
function experiment(layout, pages, kernel, budget) {
    const fingerprints = new Map();
    try {
        const plans = planPages(layout, pages, kernel, budget);
        const costs = [];
        let totalWorkUnits = 0;
        let peakScratchBytes = 0;
        for (const plan of plans) {
            const output = runPage(layout, plan);
            totalWorkUnits += output.pixelVisits;
            peakScratchBytes = Math.max(peakScratchBytes, output.scratchBytes);
            costs.push({
                page: output.id,
                selected: output.kernel,
                workUnits: output.pixelVisits,
                scratchBytes: output.scratchBytes,
            });
            fingerprints.set(output.id, digest(output.questions));
        }
        return {
            row: {
                requested: kernel,
                available: true,
                reason: null,
                totalWorkUnits,
                peakScratchBytes,
                differingPages: null,
                pages: costs,
            },
            fingerprints,
        };
    }
    catch (error) {
        if (!(error instanceof ContractError) || error.code !== "operator_budget") {
            throw error;
        }
        return {
            row: {
                requested: kernel,
                available: false,
                reason: error.message,
                totalWorkUnits: null,
                peakScratchBytes: null,
                differingPages: null,
                pages: [],
            },
            fingerprints,
        };
    }
}
export function profile(layout, pages, budget, devices) {
    const reference = experiment(layout, pages, "sparse", budget);
    const variants = [
        reference,
        experiment(layout, pages, "integral", budget),
        experiment(layout, pages, "striped", budget),
        experiment(layout, pages, "auto", budget),
    ];
    for (const variant of variants) {
        if (variant.row.available && reference.row.available) {
            variant.row.differingPages = [...variant.fingerprints]
                .filter(([page, fingerprint]) => reference.fingerprints.get(page) !== fingerprint)
                .map(([page]) => page);
        }
    }
    const deviceConditions = evaluateDeviceConditions(layout, pages, devices && devices.length ? devices : [{ id: "service", ...budget }]);
    return {
        layout: { id: layout.id, revision: layout.revision, fingerprint: digest(layout) },
        budget: { ...budget },
        referenceAvailable: reference.row.available,
        rows: variants.map(variant => variant.row),
        devices: deviceConditions,
    };
}
