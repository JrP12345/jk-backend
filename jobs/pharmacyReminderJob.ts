import { WorkerLoop } from "../utilities/workerLoop.ts";
import { queueDuePharmacyReminders } from "../services/PharmacyCustomerReminderService.ts";
const loop = new WorkerLoop();
export function startPharmacyReminderJob() { loop.start(async () => ({ processed: await queueDuePharmacyReminders() }), 60_000); }
export async function stopPharmacyReminderJob() { await loop.stop(); }
export function pharmacyReminderProgress() { return loop.progress(); }
