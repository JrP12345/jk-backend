import os from "node:os";
import { randomUUID } from "node:crypto";
import { WorkerLoop } from "../utilities/workerLoop.ts";
import { acquireOrRenewWorkerLease, releaseWorkerLease } from "../utilities/workerLease.ts";
import { reconcilePendingComplianceDocuments } from "../services/PharmacyComplianceService.ts";

const LEASE_NAME = "pharmacy-compliance-reconciliation";
const LEASE_MS = 120_000;
const INTERVAL_MS = 60_000;
const holderId = `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
const loop = new WorkerLoop();

export function startComplianceReconciliationJob() {
  loop.start(async () => {
    const acquired = await acquireOrRenewWorkerLease({
      name: LEASE_NAME,
      holderId,
      leaseMs: LEASE_MS,
    });
    if (!acquired) return { processed: 0 };
    const result = await reconcilePendingComplianceDocuments(20);
    return { processed: result.checked };
  }, INTERVAL_MS);
}

export async function stopComplianceReconciliationJob() {
  await loop.stop();
  await releaseWorkerLease(LEASE_NAME, holderId).catch(() => {});
}

export function complianceReconciliationProgress() {
  return loop.progress();
}
