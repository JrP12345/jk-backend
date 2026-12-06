import { startWorkerHealthServer } from "../utilities/workerHealthServer.ts";
import { verifyEnv } from "../utilities/config.ts";
import { outboundMessageDeliveryWorker } from "../services/OutboundMessageDeliveryWorker.ts";
import { whatsAppWebhookWorker } from "../services/WhatsAppWebhookService.ts";
import { startBillingReconciliationJob, stopBillingReconciliationJob } from "../jobs/billingReconciliationJob.ts";
import { startComplianceReconciliationJob, stopComplianceReconciliationJob, complianceReconciliationProgress } from "../jobs/complianceReconciliationJob.ts";
import { startOrganizationBrandingJob, stopOrganizationBrandingJob } from "../jobs/organizationBrandingJob.ts";
import { markShuttingDown } from "../utilities/readiness.ts";
import { startPharmacyReminderJob, stopPharmacyReminderJob, pharmacyReminderProgress } from "../jobs/pharmacyReminderJob.ts";
import { startPharmacyReportExportJob, stopPharmacyReportExportJob, pharmacyReportExportProgress } from "../jobs/pharmacyReportExportJob.ts";
import { startAppointmentReminderJob, stopAppointmentReminderJob, appointmentReminderProgress } from "../jobs/appointmentReminderJob.ts";

verifyEnv();
await import("../db.ts");
outboundMessageDeliveryWorker.start();
whatsAppWebhookWorker.start();
// These existing lease-protected jobs otherwise have no owner with RUN_INLINE_JOBS=false.
startBillingReconciliationJob();
startComplianceReconciliationJob();
startOrganizationBrandingJob();
startPharmacyReminderJob();
startPharmacyReportExportJob();
startAppointmentReminderJob();
console.log("Outbound message worker started");

const healthServer = startWorkerHealthServer({ workerName: "outboundMessageWorker", defaultPort: 5002, onProgress: () => [outboundMessageDeliveryWorker.getProgress(), whatsAppWebhookWorker.getProgress(), pharmacyReminderProgress(), pharmacyReportExportProgress(), appointmentReminderProgress(), complianceReconciliationProgress()], onMetrics: () => outboundMessageDeliveryWorker.getMetrics() });

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  markShuttingDown();
  const deadline = setTimeout(() => process.exit(1), 55_000);
  deadline.unref();
  try {
    await Promise.all([stopBillingReconciliationJob(), stopComplianceReconciliationJob(), stopOrganizationBrandingJob(), stopPharmacyReminderJob(), stopPharmacyReportExportJob(), outboundMessageDeliveryWorker.stop(), whatsAppWebhookWorker.stop(), stopAppointmentReminderJob()]);
    await healthServer.stop();
    clearTimeout(deadline);
    process.exit(0);
  } catch {
    console.error("Outbound worker drain failed; durable leases will recover unfinished work");
    process.exit(1);
  }
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
