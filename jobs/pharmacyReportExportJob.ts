import { WorkerLoop } from "../utilities/workerLoop.ts";
import { processPharmacyReportExport } from "../services/PharmacyReportExportService.ts";
const loop = new WorkerLoop();
export function startPharmacyReportExportJob() { loop.start(async () => ({ processed: await processPharmacyReportExport() }), 5000); }
export async function stopPharmacyReportExportJob() { await loop.stop(); }
export function pharmacyReportExportProgress() { return loop.progress(); }
