import type { FastifyInstance } from "fastify";
import { prescriptionAttachmentController } from "../controllers/pharmacyPrescriptionAttachments.ts";
import { pharmacyFileRecordController } from "../controllers/pharmacyFileRecords.ts";
import { comparePharmacyAlternatives } from "../controllers/pharmacyAlternatives.ts";
import { customerReminderController } from "../controllers/pharmacyCustomerReminders.ts";
import { pharmacyGatewayController } from "../controllers/pharmacyGateway.ts";
import { reportExportController } from "../controllers/pharmacyReportExports.ts";
import { globalCatalogueController } from "../controllers/pharmacyGlobalCatalogue.ts";
import { createCounterCustomer } from "../controllers/pharmacyCustomers.ts";
import { readProductStock, recoverProductStockAdjustment } from "../controllers/pharmacyProductStock.ts";
import { pharmacySaleControlController } from "../controllers/pharmacySaleControls.ts";
import { getCounterOverview } from "../controllers/pharmacyCounterOverview.ts";
import { stockReconciliationController } from "../controllers/pharmacyStockReconciliation.ts";
import { externalPrescriptionController } from "../controllers/pharmacyExternalPrescriptions.ts";
import { getPickupQueue, resolvePickupTicket, getStaffPickupAttachment, updatePickup, getStorefront, updateStorefront } from "../controllers/pharmacyStorefront.ts";
import { authenticate, checkPermission } from "../middleware/auth.ts";
import { requireModule } from "../middleware/moduleGuard.ts";
import { requirePharmacyStaff, requirePharmacyAction } from "../middleware/pharmacyGuard.ts";
import { getPharmacyCapabilities, getPharmacySettings, savePharmacySettings, getPharmacyRolePresets } from "../controllers/pharmacySettings.ts";
import { pharmacySettingsSchema } from "../schemas/pharmacySettings.ts";
import pharmacyPurchaseRoutes from "./pharmacyPurchases.ts";
import { postCounterInvoice, getCounterOperation, getCounterInvoice, listCounterInvoices, postCounterQuote, searchCounterProducts, searchCounterCustomers } from "../controllers/pharmacySales.ts";
import { assignPharmacyBarcodes, quickCreateCounterProduct } from "../controllers/pharmacyBarcodes.ts";
import { getCounterCataloguePage } from "../controllers/pharmacyCatalogue.ts";
import { postPharmacyCollection, payPharmacyInvoice, getPharmacyCollectionOperation, listPharmacyCollections } from "../controllers/pharmacyCollections.ts";
import { postPharmacyStockReceipt, getPharmacyStockReceipt } from "../controllers/pharmacyStockReceipts.ts";
import { listReturnInvoices, getReturnSource, quoteReturn, postReturn, getReturnOperation, getReturn } from "../controllers/pharmacyReturns.ts";
import { postPharmacySettlement, getPharmacySettlementOperation, getPharmacyRefundSource, getPharmacySupplierStatement, getPharmacyCustomerStatement, listPharmacySettlementParties, listPharmacyRefundInvoices } from "../controllers/pharmacySettlements.ts";
import { postOpeningBalance, getOpeningBalance, getOpeningBalanceOperation } from "../controllers/pharmacyOpeningBalances.ts";
import { assertMedicineBodyTypes } from "../utilities/medicineCatalogue.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { errorResponse } from "../utilities/helpers.ts";
import type { PharmacyAction } from "../utilities/pharmacyPermissions.ts";
import { readCashierDrawer, postCashierDrawer, getCashierDrawerOperation } from "../controllers/cashierDrawer.ts";
import { getPharmacyReportCatalogue, getPharmacyReport, exportPharmacyAccounting } from "../controllers/pharmacyReports.ts";
import { postPharmacyImport, getPharmacyImport, listPharmacyImports } from "../controllers/pharmacyImports.ts";
import { createMedicineSchema, updateMedicineSchema, medicineListSchema, dispensePrescriptionSchema, stockAdjustmentSchema } from "../schemas/clinical.ts";
import { getPharmacyTaxProfile, savePharmacyTaxProfile, reviewMedicineTax } from "../controllers/pharmacyTax.ts";
import { pharmacyTaxProfileSchema, medicineTaxReviewSchema } from "../schemas/pharmacyTax.ts";
import { pharmacyNumberingSettings, pharmacyNumberingSchema, assertPharmacyNumberingBody } from "../controllers/pharmacyInvoiceNumbering.ts";
import { offlineDeviceController } from "../controllers/pharmacyOfflineDevice.ts";
import { getPharmacyCounterAvailability } from "../controllers/pharmacyCounterAvailability.ts";
import { getPharmacyDailyOverview } from "../controllers/pharmacyDailyOverview.ts";
import { getOfflineAuthority, getOfflineSnapshotPage, offlineCheckoutController } from "../controllers/pharmacyOfflineAuthority.ts";
import { getPharmacyProfessionalReview, savePharmacyProfessionalReview, reviewMedicineDispensing } from "../controllers/pharmacyDispensing.ts";
import { pharmacyProfessionalReviewSchema, pharmacyDispensingReviewSchema } from "../schemas/pharmacyDispensing.ts";
import {
  createMedicine,
  getMedicines,
  updateMedicine,
  deleteMedicine,
  dispensePrescription,
  getPendingPrescriptionsController,
  createMedicineBatch,
  getMedicineBatches,
  getExpiringMedicinesController,
  adjustStock,
  getStockMovements,
  getDispenseOperationController,
} from "../controllers/medicine.ts";

export default async function pharmacyRoutes(app: FastifyInstance) {
  await app.register(pharmacyPurchaseRoutes);
  const validateMedicineTypes = async (req: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
    try { assertMedicineBodyTypes(req.body); }
    catch (error) { return reply.code(error instanceof CommandError ? error.statusCode : 400).send(errorResponse(error instanceof Error ? error.message : "Invalid medicine fields")); }
  };
  const action = (permission: PharmacyAction) => ({ preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requirePharmacyAction(permission)] });
  app.post("/api/pharmacy/reports/:kind/accounting-export", action("viewReports"), exportPharmacyAccounting);
  app.get("/api/pharmacy/medicines/:id/alternatives", action("viewStock"), comparePharmacyAlternatives);
  app.get("/api/pharmacy/customer-reminders", action("manageCustomers"), customerReminderController("list"));
  app.post("/api/pharmacy/customer-reminders", action("manageCustomers"), customerReminderController("schedule"));
  app.post("/api/pharmacy/customer-reminders/:id/cancel", action("manageCustomers"), customerReminderController("cancel"));
  app.get("/api/pharmacy/customer-reminder-operations/:key", action("manageCustomers"), customerReminderController("recover"));
  app.get("/api/pharmacy/merchant-gateway", action("manageSettings"), pharmacyGatewayController("settings"));
  app.put("/api/pharmacy/merchant-gateway", action("manageSettings"), pharmacyGatewayController("save"));
  app.post("/api/pharmacy/payment-intents", action("collect"), pharmacyGatewayController("create"));
  app.get("/api/pharmacy/payment-intents", action("collect"), pharmacyGatewayController("read"));
  app.post("/api/pharmacy/payment-intents/:id/confirm", action("collect"), pharmacyGatewayController("confirm"));
  app.get("/api/pharmacy/merchant-settlements", action("viewSettlements"), pharmacyGatewayController("settlements"));
  app.post("/api/pharmacy/report-exports", action("viewReports"), reportExportController("request"));
  app.get("/api/pharmacy/report-exports/:key", action("viewReports"), reportExportController("read"));
  app.get("/api/pharmacy/report-exports/:key/download", action("viewReports"), reportExportController("download"));
  app.post("/api/public/pharmacy/merchant-webhook/:organizationId", { bodyLimit: 128 * 1024, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, pharmacyGatewayController("webhook"));
  const imports = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy")] };
  app.get("/api/pharmacy/catalogue/global", action("viewStock"), globalCatalogueController());
  app.post("/api/pharmacy/catalogue/global/:id/adopt", action("manageCatalog"), globalCatalogueController(true));
  app.get("/api/pharmacy/medicines/:id/sale-controls", action("viewStock"), pharmacySaleControlController("read"));
  app.get("/api/pharmacy/locations/:locationId/offline-authority/:authorityId/sale-control-status", action("viewSales"), pharmacySaleControlController("offline"));
  const externalRead = action("viewExternalPrescriptions"), externalWrite = action("externalDispense");
  app.get("/api/pharmacy/prescription-files", action("readFiles"), pharmacyFileRecordController("history"));
  app.get("/api/pharmacy/prescription-files/:fileId/download", action("readFiles"), pharmacyFileRecordController("download"));
  const fileManagement = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requirePharmacyAction("readFiles"), requirePharmacyAction("manageRecords")] };
  app.get("/api/pharmacy/prescription-files/:fileId/custody", fileManagement, pharmacyFileRecordController("read"));
  app.put("/api/pharmacy/prescription-files/:fileId/custody", fileManagement, pharmacyFileRecordController("update"));
  app.post("/api/pharmacy/prescription-files/:fileId/reconcile-uploads", fileManagement, pharmacyFileRecordController("reconcile"));
  app.post("/api/pharmacy/prescription-files/:fileId/remove-bytes", { ...fileManagement, config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, pharmacyFileRecordController("purge"));
  const clinicFileRead = action("viewRxQueue"), clinicFileWrite = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requirePharmacyAction("viewRxQueue"), requirePharmacyAction("dispense")] };
  app.get("/api/pharmacy/clinic-prescriptions/:id/files", clinicFileRead, prescriptionAttachmentController("list", "clinic"));
  app.get("/api/pharmacy/clinic-prescriptions/:id/file-download", clinicFileRead, prescriptionAttachmentController("download", "clinic"));
  app.post("/api/pharmacy/clinic-prescriptions/:id/files", { ...clinicFileWrite, bodyLimit: 6 * 1024 * 1024, config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, prescriptionAttachmentController("upload", "clinic"));
  app.get("/api/pharmacy/external-prescriptions/:id/files", externalRead, prescriptionAttachmentController("list"));
  app.get("/api/pharmacy/external-prescriptions/:id/file-download", externalRead, prescriptionAttachmentController("download"));
  app.post("/api/pharmacy/external-prescriptions/:id/files", { ...externalWrite, bodyLimit: 6 * 1024 * 1024, config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, prescriptionAttachmentController("upload"));
  app.get("/api/pharmacy/external-prescriptions", externalRead, externalPrescriptionController("list"));
  app.get("/api/pharmacy/external-prescriptions/products", externalWrite, externalPrescriptionController("products"));
  app.get("/api/pharmacy/external-prescriptions/:id", externalRead, externalPrescriptionController("read"));
  app.get("/api/pharmacy/external-prescription-invoices/:id", externalRead, externalPrescriptionController("bill"));
  app.post("/api/pharmacy/external-prescriptions", externalWrite, externalPrescriptionController("record"));
  app.post("/api/pharmacy/external-prescriptions/:id/cancel", externalRead, externalPrescriptionController("cancel"));
  app.post("/api/pharmacy/external-prescriptions/quote", externalWrite, externalPrescriptionController("quote"));
  app.post("/api/pharmacy/external-prescriptions/supply", externalWrite, externalPrescriptionController("supply"));
  app.get("/api/pharmacy/external-prescription-operations/:key", externalRead, getCounterOperation);
  app.post("/api/pharmacy/imports/inspect", imports, postPharmacyImport("inspect"));
  app.post("/api/pharmacy/imports/preview", imports, postPharmacyImport("preview"));
  app.get("/api/pharmacy/imports", imports, listPharmacyImports);
  app.get("/api/pharmacy/imports/:id", imports, getPharmacyImport());
  app.get("/api/pharmacy/imports/:id/export", imports, getPharmacyImport(true));
  app.post("/api/pharmacy/imports/:id/commit", imports, postPharmacyImport("commit"));
  const settings = { preHandler: [authenticate, requirePharmacyStaff, requirePharmacyAction("manageSettings")] };
  const countPath = "/api/pharmacy/locations/:locationId/stock-reconciliation";
  app.get(countPath, settings, stockReconciliationController("snapshot"));
  app.post(`${countPath}/preview`, { ...settings, bodyLimit: 8 * 1024 * 1024 }, stockReconciliationController("preview"));
  app.post(`${countPath}/commit`, { ...settings, bodyLimit: 8 * 1024 * 1024 }, stockReconciliationController("commit"));
  app.get(`${countPath}/operations/:key`, settings, stockReconciliationController("recover"));
  app.get("/api/pharmacy/locations/:locationId/storefront", settings, getStorefront);
  app.put("/api/pharmacy/locations/:locationId/storefront", settings, updateStorefront);
  app.get("/api/pharmacy/pickups", action("viewSales"), getPickupQueue);
  app.post("/api/pharmacy/pickups/scan", action("viewSales"), resolvePickupTicket);
  app.get("/api/pharmacy/pickups/:id/attachments/:attachmentId", action("viewSales"), getStaffPickupAttachment);
  app.post("/api/pharmacy/pickups/:id/transition", action("viewSales"), updatePickup);
  const transfers = action("transferStock");
  const { pharmacyTransferController } = await import("../controllers/pharmacyTransfers.ts");
  app.get("/api/pharmacy/transfer-products", transfers, pharmacyTransferController("products"));
  app.get("/api/pharmacy/transfer-source-lots", transfers, pharmacyTransferController("lots"));
  app.get("/api/pharmacy/transfers", transfers, pharmacyTransferController("list"));
  app.get("/api/pharmacy/transfers/:id", transfers, pharmacyTransferController("read"));
  app.get("/api/pharmacy/transfer-operations/:key", transfers, pharmacyTransferController("recover"));
  app.post("/api/pharmacy/transfers", transfers, pharmacyTransferController("create"));
  for (const stage of ["approve", "dispatch", "receive", "resolve", "cancel"] as const) app.post(`/api/pharmacy/transfers/:id/${stage}`, transfers, pharmacyTransferController(stage));
  app.get("/api/pharmacy/reports", action("viewReports"), getPharmacyReportCatalogue);
  app.get("/api/pharmacy/daily-overview", action("viewReports"), getPharmacyDailyOverview);
  app.get("/api/pharmacy/reports/:kind", action("viewReports"), getPharmacyReport());
  app.get("/api/pharmacy/reports/:kind/export", action("viewReports"), getPharmacyReport(true));
  app.get("/api/pharmacy/reports/:kind/complete", action("viewReports"), getPharmacyReport(false, false, true));
  app.get("/api/pharmacy/reports/:kind/export-complete", action("viewReports"), getPharmacyReport(true, false, true));
  app.get("/api/pharmacy/stock-alerts/:kind", action("viewStock"), getPharmacyReport(false, true));
  app.get("/api/pharmacy/till", action("viewTill"), readCashierDrawer());
  app.get("/api/pharmacy/till/history", action("viewTill"), readCashierDrawer(true));
  app.get("/api/pharmacy/till/:id", action("viewTill"), readCashierDrawer());
  app.post("/api/pharmacy/till/open", action("openTill"), postCashierDrawer("open"));
  app.post("/api/pharmacy/till/:id/close", action("closeTill"), postCashierDrawer("close"));
  app.post("/api/pharmacy/till/:id/movements", action("moveTillCash"), postCashierDrawer("movement"));
  app.get("/api/pharmacy/till-operations/:key", action("viewTill"), getCashierDrawerOperation());
  app.post("/api/pharmacy/sales", action("sell"), postCounterInvoice);
  app.post("/api/pharmacy/sales/quote", action("sell"), postCounterQuote);
  app.post("/api/pharmacy/sales/quick-product", action("manageCatalog"), quickCreateCounterProduct);
  app.get("/api/pharmacy/sales/products", action("sell"), searchCounterProducts);
  app.post("/api/pharmacy/barcodes/assign", action("manageCatalog"), assignPharmacyBarcodes);
  app.get("/api/pharmacy/sales/catalogue", action("sell"), getCounterCataloguePage);
  app.get("/api/pharmacy/sales/overview", action("viewSales"), getCounterOverview);
  app.get("/api/pharmacy/sales/customers", action("sell"), searchCounterCustomers);
  app.post("/api/pharmacy/sales/customers", action("manageCustomers"), createCounterCustomer);
  app.get("/api/pharmacy/sale-operations/:key", action("viewSales"), getCounterOperation);
  app.get("/api/pharmacy/invoices", action("viewSales"), listCounterInvoices);
  app.get("/api/pharmacy/invoices/:id", action("viewSales"), getCounterInvoice);
  app.post("/api/pharmacy/invoices/:id/collections", action("collect"), postPharmacyCollection);
  app.post("/api/pharmacy/invoices/:id/pay", action("collect"), payPharmacyInvoice);
  app.get("/api/pharmacy/invoices/:id/collections", action("viewSales"), listPharmacyCollections);
  app.get("/api/pharmacy/collection-operations/:key", action("viewSales"), getPharmacyCollectionOperation);
  app.get("/api/pharmacy/return-invoices", action("viewReturns"), listReturnInvoices);
  app.get("/api/pharmacy/invoices/:id/return-source", action("viewReturns"), getReturnSource);
  app.post("/api/pharmacy/invoices/:id/returns/quote", action("processReturn"), quoteReturn);
  app.post("/api/pharmacy/invoices/:id/returns", { preHandler: [...action("processReturn").preHandler, requirePharmacyAction("approveReturn")] }, postReturn);
  app.get("/api/pharmacy/return-operations/:key", action("viewReturns"), getReturnOperation);
  app.get("/api/pharmacy/returns/:id", action("viewReturns"), getReturn);
  app.post("/api/pharmacy/settlements/:kind", action("settle"), postPharmacySettlement);
  app.get("/api/pharmacy/cash-operations/:key", action("viewSettlements"), getPharmacySettlementOperation);
  app.get("/api/pharmacy/settlement-parties", action("viewSettlements"), listPharmacySettlementParties);
  app.get("/api/pharmacy/refund-invoices", action("viewReturns"), listPharmacyRefundInvoices);
  app.get("/api/pharmacy/invoices/:id/refund-source", action("viewReturns"), getPharmacyRefundSource);
  app.get("/api/pharmacy/suppliers/:id/statement", action("viewPurchases"), getPharmacySupplierStatement);
  app.get("/api/pharmacy/customers/:id/statement", action("viewReturns"), getPharmacyCustomerStatement);
  app.post("/api/pharmacy/opening-balances", action("openingBalances"), postOpeningBalance);
  app.get("/api/pharmacy/opening-balances/:id", action("viewSettlements"), getOpeningBalance);
  app.get("/api/pharmacy/opening-balance-operations/:key", action("viewSettlements"), getOpeningBalanceOperation);
  app.get("/api/pharmacy/locations/:locationId/capabilities", { preHandler: [authenticate, requirePharmacyStaff] }, getPharmacyCapabilities);
  app.get("/api/pharmacy/locations/:locationId/settings", settings, getPharmacySettings);
  app.patch("/api/pharmacy/locations/:locationId/settings", { ...settings, schema: pharmacySettingsSchema }, savePharmacySettings);
  app.get("/api/pharmacy/role-presets", { preHandler: [authenticate, requirePharmacyStaff, checkPermission("ADMINISTRATIVE_GOVERNANCE")] }, getPharmacyRolePresets);
  const configurePharmacyTax = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), checkPermission("MANAGE_ORGANIZATION")] };
  app.get("/api/pharmacy/medicines/:id/recall-impact", configurePharmacyTax, pharmacySaleControlController("impact"));
  app.put("/api/pharmacy/medicines/:id/sale-control", configurePharmacyTax, pharmacySaleControlController("product"));
  app.put("/api/pharmacy/batches/:id/sale-control", configurePharmacyTax, pharmacySaleControlController("batch"));
  const devicePath = "/api/pharmacy/locations/:locationId/offline-device";
  app.get("/api/pharmacy/locations/:locationId/counter-availability", action("sell"), getPharmacyCounterAvailability);
  app.get("/api/pharmacy/locations/:locationId/offline-authority", action("viewSales"), getOfflineAuthority);
  app.get("/api/pharmacy/locations/:locationId/offline-authority/:authorityId/snapshot/:page", action("viewSales"), getOfflineSnapshotPage);
  const authorityPath = "/api/pharmacy/locations/:locationId/offline-authority";
  app.get(`${authorityPath}/:authorityId/grant`, action("viewSales"), offlineCheckoutController("grant"));
  for (const command of ["acquire", "prepare", "activate", "cancel", "close"] as const)
    app.post(`${authorityPath}/${command}`, { ...configurePharmacyTax, bodyLimit: 16384 }, offlineCheckoutController(command));
  app.post(`${authorityPath}/import`, { ...action("viewSales"), bodyLimit: 3 * 1024 * 1024 }, offlineCheckoutController("import"));
  app.get(devicePath, configurePharmacyTax, offlineDeviceController("read"));
  app.get(`${devicePath}/history/:deviceId`, configurePharmacyTax, offlineDeviceController("history"));
  app.post(`${devicePath}/challenge`, { ...configurePharmacyTax, bodyLimit: 8192 }, offlineDeviceController("challenge"));
  app.post(`${devicePath}/enroll`, { ...configurePharmacyTax, bodyLimit: 8192 }, offlineDeviceController("enroll"));
  app.post(`${devicePath}/revoke`, { ...configurePharmacyTax, bodyLimit: 8192 }, offlineDeviceController("revoke"));
  app.post(`${devicePath}/cancel`, { ...configurePharmacyTax, bodyLimit: 8192 }, offlineDeviceController("cancel"));
  app.get("/api/pharmacy/locations/:locationId/invoice-numbering", configurePharmacyTax, pharmacyNumberingSettings());
  app.put("/api/pharmacy/locations/:locationId/invoice-numbering", { ...configurePharmacyTax, preValidation: assertPharmacyNumberingBody, schema: pharmacyNumberingSchema }, pharmacyNumberingSettings(true));
  app.get("/api/pharmacy/locations/:locationId/tax-profile", configurePharmacyTax, getPharmacyTaxProfile);
  app.put("/api/pharmacy/locations/:locationId/tax-profile", { ...configurePharmacyTax, schema: pharmacyTaxProfileSchema }, savePharmacyTaxProfile);
  app.put("/api/pharmacy/medicines/:id/tax-classification", { ...configurePharmacyTax, schema: medicineTaxReviewSchema }, reviewMedicineTax);
  app.put("/api/pharmacy/locations/:locationId/professionals/:userId/:profession", { ...configurePharmacyTax, schema: pharmacyProfessionalReviewSchema }, savePharmacyProfessionalReview);
  app.get("/api/pharmacy/locations/:locationId/professionals/:userId/:profession", configurePharmacyTax, getPharmacyProfessionalReview);
  app.put("/api/pharmacy/medicines/:id/dispensing-classification", { ...configurePharmacyTax, schema: pharmacyDispensingReviewSchema }, reviewMedicineDispensing);

  app.post("/api/medicines", { ...action("manageCatalog"), preValidation: validateMedicineTypes, schema: createMedicineSchema }, createMedicine);
  app.get("/api/medicines", { ...action("viewStock"), schema: medicineListSchema }, getMedicines);
  app.put("/api/medicines/:id", { ...action("manageCatalog"), preValidation: validateMedicineTypes, schema: updateMedicineSchema }, updateMedicine);
  app.delete("/api/medicines/:id", action("manageCatalog"), deleteMedicine);
  app.post("/api/pharmacy/dispense", { ...action("dispense"), schema: dispensePrescriptionSchema }, dispensePrescription);
  app.get("/api/pharmacy/dispense-operations/:key", action("recoverDispense"), getDispenseOperationController);
  app.get("/api/pharmacy/pending-prescriptions", action("viewRxQueue"), getPendingPrescriptionsController);
  app.get("/api/pharmacy/prescriptions/pending", action("viewRxQueue"), getPendingPrescriptionsController);
  app.post("/api/pharmacy/adjust-stock", { ...action("adjustStock"), schema: stockAdjustmentSchema }, adjustStock);
  app.get("/api/pharmacy/medicines/:id/stock-movements", action("readMovements"), getStockMovements);
  app.get("/api/pharmacy/medicines/:id/stock-state", action("viewStock"), readProductStock);
  app.get("/api/pharmacy/medicines/:id/stock-adjustments/:key", action("readMovements"), recoverProductStockAdjustment);

  // Multi-Batch & Expiration Tracking
  app.post("/api/pharmacy/batches", action("receiveStock"), createMedicineBatch);
  app.post("/api/pharmacy/stock-receipts", action("receiveStock"), postPharmacyStockReceipt);
  app.get("/api/pharmacy/stock-receipts/:key", action("readMovements"), getPharmacyStockReceipt);
  app.get("/api/pharmacy/medicines/:id/batches", action("viewStock"), getMedicineBatches);
  app.get("/api/pharmacy/expiring", action("viewStock"), getExpiringMedicinesController);
}
