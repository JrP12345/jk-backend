import type { FastifyInstance } from "fastify";
import "../services/PharmacyComplianceEvents.ts";
import { prescriptionAttachmentController } from "../controllers/pharmacyPrescriptionAttachments.ts";
import { pharmacyFileRecordController } from "../controllers/pharmacyFileRecords.ts";
import { comparePharmacyAlternatives } from "../controllers/pharmacyAlternatives.ts";
import { customerReminderController } from "../controllers/pharmacyCustomerReminders.ts";
import { pharmacyDocumentShareController } from "../controllers/pharmacyDocumentShares.ts";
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
import { requirePharmacyStaff, requirePharmacyAction, requireAnyPharmacyAction, requireWholesaleChannel } from "../middleware/pharmacyGuard.ts";
import {
  postWholesaleQuote,
  postWholesaleInvoice,
  getWholesaleOperation,
  getWholesaleInvoicePdf,
  getWholesaleProducts,
  getWholesaleCustomers,
  pharmacyComplianceGatewayController,
  getPharmacyComplianceGatewayCapabilities,
  getPharmacyComplianceGatewayStatus,
  postPharmacyComplianceGatewayTest,
  postPharmacyComplianceGatewayResetSession,
  putWholesaleDispatch,
  getWholesaleDispatchPdf,
  getWholesaleEinvoiceJson,
  postWholesaleIrnGenerate,
  postWholesaleIrnReconcile,
  postWholesaleIrnManual,
  postWholesaleIrnCancel,
  getDocumentEwbJson,
  postDocumentEwbGenerate,
  postDocumentEwbManual,
  postDocumentEwbPartB,
  postDocumentEwbReconcile,
  postDocumentEwbExtend,
  postDocumentEwbCancel,
  getCreditNoteCompliance,
  getCreditNoteEinvoiceJson,
  postCreditNoteIrn,
  postCreditNoteIrnReconcile,
  postCreditNoteIrnCancel,
  getFinancialNoteCompliance,
  getFinancialNoteEinvoiceJson,
  postFinancialNoteIrn,
  postFinancialNoteIrnReconcile,
  postFinancialNoteIrnCancel,
  postDeliveryChallan,
  getDeliveryChallanList,
  getDeliveryChallanDetail,
  getDeliveryChallanPdf,
  postConvertChallan,
  postReturnChallan,
  getWholesaleRateContracts,
  putWholesaleRateContract,
} from "../controllers/pharmacyWholesale.ts";
import { getPharmacyCapabilities, getPharmacySettings, savePharmacySettings, getPharmacyRolePresets } from "../controllers/pharmacySettings.ts";
import { pharmacySettingsSchema } from "../schemas/pharmacySettings.ts";
import pharmacyPurchaseRoutes from "./pharmacyPurchases.ts";
import { postCounterInvoice, getCounterOperation, getCounterInvoice, listCounterInvoices, postCounterQuote, searchCounterProducts, searchCounterCustomers } from "../controllers/pharmacySales.ts";
import { assignPharmacyBarcodes, quickCreateCounterProduct } from "../controllers/pharmacyBarcodes.ts";
import { getCounterCataloguePage } from "../controllers/pharmacyCatalogue.ts";
import { postPharmacyCollection, payPharmacyInvoice, getPharmacyCollectionOperation, listPharmacyCollections } from "../controllers/pharmacyCollections.ts";
import { postPharmacyStockReceipt, getPharmacyStockReceipt } from "../controllers/pharmacyStockReceipts.ts";
import { listReturnInvoices, getReturnSource, quoteReturn, postReturn, postUnlinkedExpiryReturn, getReturnOperation, getReturn } from "../controllers/pharmacyReturns.ts";
import { postPharmacySettlement, postBeatCollection, postCustomerPdcResolution, getPharmacySettlementOperation, getPharmacyRefundSource, getPharmacySupplierStatement, getPharmacyCustomerStatement, getPharmacyCustomerStatementPdf, listPharmacySettlementParties, listPharmacyRefundInvoices, getPharmacyFinancialNotes, postPharmacyFinancialNote } from "../controllers/pharmacySettlements.ts";
import { postOpeningBalance, getOpeningBalance, getOpeningBalanceOperation } from "../controllers/pharmacyOpeningBalances.ts";
import { assertMedicineBodyTypes } from "../utilities/medicineCatalogue.ts";
import { CommandError } from "../services/CommandReceiptService.ts";
import { errorResponse } from "../utilities/helpers.ts";
import type { PharmacyAction } from "../utilities/pharmacyPermissions.ts";
import {
  readCashierDrawer,
  postCashierDrawer,
  getCashierDrawerOperation,
  getTillReconciliation,
  postResolveDrawerVariance,
} from "../controllers/cashierDrawer.ts";
import {
  getGstr3bPrep,
  postGstr3bJsonExport,
  postGstr3bTallyExport,
  getGstReconciliation,
  getAccountingPeriods,
  postCloseAccountingPeriod,
  postReopenAccountingPeriod,
  postRecordFilingAck,
  postFyCloseAndCarryForward,
} from "../controllers/pharmacyAccountingPeriod.ts";
import { getPharmacyReportCatalogue, getPharmacyReport, exportPharmacyAccounting, exportPharmacyGstr1Json } from "../controllers/pharmacyReports.ts";
import { postPharmacyImport, getPharmacyImport, listPharmacyImports } from "../controllers/pharmacyImports.ts";
import { createMedicineSchema, updateMedicineSchema, medicineListSchema, dispensePrescriptionSchema, stockAdjustmentSchema } from "../schemas/clinical.ts";
import { getPharmacyTaxProfile, savePharmacyTaxProfile, reviewMedicineTax } from "../controllers/pharmacyTax.ts";
import { pharmacyTaxProfileSchema, medicineTaxReviewSchema } from "../schemas/pharmacyTax.ts";
import { pharmacyNumberingSettings, pharmacyNumberingSchema, assertPharmacyNumberingBody } from "../controllers/pharmacyInvoiceNumbering.ts";
import { offlineDeviceController } from "../controllers/pharmacyOfflineDevice.ts";
import { getPharmacyCounterAvailability } from "../controllers/pharmacyCounterAvailability.ts";
import { getPharmacyDailyOverview } from "../controllers/pharmacyDailyOverview.ts";
import { getOfflineAuthority, getOfflineLanSeed, getOfflineSnapshotPage, offlineCheckoutController } from "../controllers/pharmacyOfflineAuthority.ts";
import { getPharmacyLocationMembers, getPharmacyProfessionalReview, savePharmacyProfessionalReview, reviewMedicineDispensing } from "../controllers/pharmacyDispensing.ts";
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
  app.post("/api/pharmacy/reports/gstr1/json-export", action("viewReports"), exportPharmacyGstr1Json);
  app.get("/api/pharmacy/medicines/:id/alternatives", action("viewStock"), comparePharmacyAlternatives);
  app.get("/api/pharmacy/customer-reminders", action("manageCustomers"), customerReminderController("list"));
  app.post("/api/pharmacy/customer-reminders", action("manageCustomers"), customerReminderController("schedule"));
  app.post("/api/pharmacy/customer-reminders/:id/cancel", action("manageCustomers"), customerReminderController("cancel"));
  app.get("/api/pharmacy/customer-reminder-operations/:key", action("manageCustomers"), customerReminderController("recover"));
  const retailShareAccess = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["sell", "collect", "manageCustomers"])] };
  const wholesaleShareAccess = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["sellWholesale", "manageCustomers"])] };
  app.post("/api/pharmacy/sales/:id/send-whatsapp", retailShareAccess, pharmacyDocumentShareController("retail"));
  app.post("/api/pharmacy/wholesale/invoices/:id/send-whatsapp", wholesaleShareAccess, pharmacyDocumentShareController("wholesale"));
  app.post("/api/pharmacy/wholesale/challans/:id/send-whatsapp", wholesaleShareAccess, pharmacyDocumentShareController("challan"));
  app.post("/api/pharmacy/purchase-orders/:id/supplier-whatsapp", action("managePurchases"), pharmacyDocumentShareController("purchase_order"));
  app.put(
    "/api/pharmacy/parties/:id/whatsapp-consent",
    { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["manageCustomers", "managePurchases"])] },
    pharmacyDocumentShareController("party_consent"),
  );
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
  app.get(countPath, action("manageSettings"), stockReconciliationController("snapshot"));
  app.post(`${countPath}/preview`, { ...action("manageSettings"), bodyLimit: 8 * 1024 * 1024 }, stockReconciliationController("preview"));
  app.post(`${countPath}/commit`, { ...action("manageSettings"), bodyLimit: 8 * 1024 * 1024 }, stockReconciliationController("commit"));
  app.get(`${countPath}/operations/:key`, action("manageSettings"), stockReconciliationController("recover"));
  app.get("/api/pharmacy/locations/:locationId/storefront", action("manageSettings"), getStorefront);
  app.put("/api/pharmacy/locations/:locationId/storefront", action("manageSettings"), updateStorefront);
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
  app.get("/api/pharmacy/transfers/:id/document", transfers, pharmacyTransferController("document"));
  app.get("/api/pharmacy/transfers/:id/compliance/:operation", transfers, pharmacyTransferController("compliance"));
  app.post("/api/pharmacy/transfers/:id/compliance/:operation", transfers, pharmacyTransferController("compliance"));
  app.get("/api/pharmacy/transfer-operations/:key", transfers, pharmacyTransferController("recover"));
  app.post("/api/pharmacy/transfers", transfers, pharmacyTransferController("create"));
  for (const stage of ["approve", "prepare_documents", "dispatch", "receive", "resolve", "cancel"] as const) app.post(`/api/pharmacy/transfers/:id/${stage}`, transfers, pharmacyTransferController(stage));
  app.get("/api/pharmacy/reports", action("viewReports"), getPharmacyReportCatalogue);
  app.get("/api/pharmacy/daily-overview", action("viewReports"), getPharmacyDailyOverview);
  app.get("/api/pharmacy/reports/:kind", action("viewReports"), getPharmacyReport());
  app.get("/api/pharmacy/reports/:kind/export", action("viewReports"), getPharmacyReport(true));
  app.get("/api/pharmacy/reports/:kind/complete", action("viewReports"), getPharmacyReport(false, false, true));
  app.get("/api/pharmacy/reports/:kind/export-complete", action("viewReports"), getPharmacyReport(true, false, true));
  app.get("/api/pharmacy/stock-alerts/:kind", action("viewStock"), getPharmacyReport(false, true));
  app.get("/api/pharmacy/till", action("viewTill"), readCashierDrawer());
  app.get("/api/pharmacy/till/history", action("viewTill"), readCashierDrawer(true));
  app.get("/api/pharmacy/till/reconciliation", action("viewTill"), getTillReconciliation);
  app.get("/api/pharmacy/till/:id", action("viewTill"), readCashierDrawer());
  app.post("/api/pharmacy/till/open", action("openTill"), postCashierDrawer("open"));
  app.post("/api/pharmacy/till/:id/close", action("closeTill"), postCashierDrawer("close"));
  app.post("/api/pharmacy/till/:id/movements", action("moveTillCash"), postCashierDrawer("movement"));
  app.post("/api/pharmacy/till/:id/resolve-variance", action("closeTill"), postResolveDrawerVariance);
  app.get("/api/pharmacy/till-operations/:key", action("viewTill"), getCashierDrawerOperation());
  app.post("/api/pharmacy/sales", action("sell"), postCounterInvoice);
  app.post("/api/pharmacy/sales/quote", action("sell"), postCounterQuote);
  const wholesaleQuoteAccess = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["viewWholesale", "sellWholesale"])] };
  const wholesalePdfAccess = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["viewWholesale", "sellWholesale", "viewSales"])] };
  const wholesaleActive = { preHandler: [...wholesaleQuoteAccess.preHandler, requireWholesaleChannel] };
  app.post("/api/pharmacy/wholesale/quote", wholesaleActive, postWholesaleQuote);
  app.post("/api/pharmacy/wholesale/invoices", action("sellWholesale"), postWholesaleInvoice);
  app.get("/api/pharmacy/wholesale/operations/:key", wholesaleQuoteAccess, getWholesaleOperation);
  app.get("/api/pharmacy/wholesale/invoices/:id/pdf", wholesalePdfAccess, getWholesaleInvoicePdf);
  app.get("/api/pharmacy/wholesale/invoices/:id/dispatch-pdf", wholesalePdfAccess, getWholesaleDispatchPdf);
  app.put("/api/pharmacy/wholesale/invoices/:id/dispatch", action("sellWholesale"), putWholesaleDispatch("invoice"));
  app.get("/api/pharmacy/wholesale/invoices/:id/e-invoice/json", wholesalePdfAccess, getWholesaleEinvoiceJson);
  app.post("/api/pharmacy/wholesale/invoices/:id/e-invoice/generate", action("sellWholesale"), postWholesaleIrnGenerate);
  app.post("/api/pharmacy/wholesale/invoices/:id/e-invoice/reconcile", action("sellWholesale"), postWholesaleIrnReconcile);
  app.post("/api/pharmacy/wholesale/invoices/:id/e-invoice/manual", action("sellWholesale"), postWholesaleIrnManual);
  app.post("/api/pharmacy/wholesale/invoices/:id/e-invoice/cancel", action("sellWholesale"), postWholesaleIrnCancel);
  app.get("/api/pharmacy/wholesale/invoices/:id/e-way-bill/json", wholesalePdfAccess, getDocumentEwbJson("invoice"));
  app.post("/api/pharmacy/wholesale/invoices/:id/e-way-bill/generate", action("sellWholesale"), postDocumentEwbGenerate("invoice"));
  app.post("/api/pharmacy/wholesale/invoices/:id/e-way-bill/reconcile", action("sellWholesale"), postDocumentEwbReconcile("invoice"));
  app.post("/api/pharmacy/wholesale/invoices/:id/e-way-bill/manual", action("sellWholesale"), postDocumentEwbManual("invoice"));
  app.post("/api/pharmacy/wholesale/invoices/:id/e-way-bill/part-b", action("sellWholesale"), postDocumentEwbPartB("invoice"));
  app.post("/api/pharmacy/wholesale/invoices/:id/e-way-bill/extend", action("sellWholesale"), postDocumentEwbExtend("invoice"));
  app.post("/api/pharmacy/wholesale/invoices/:id/e-way-bill/cancel", action("sellWholesale"), postDocumentEwbCancel("invoice"));
  app.get("/api/pharmacy/wholesale/challans", wholesaleQuoteAccess, getDeliveryChallanList);
  app.post("/api/pharmacy/wholesale/challans", action("sellWholesale"), postDeliveryChallan);
  app.get("/api/pharmacy/wholesale/challans/:id", wholesaleQuoteAccess, getDeliveryChallanDetail);
  app.get("/api/pharmacy/wholesale/challans/:id/pdf", wholesalePdfAccess, getDeliveryChallanPdf);
  app.put("/api/pharmacy/wholesale/challans/:id/dispatch", action("sellWholesale"), putWholesaleDispatch("challan"));
  app.get("/api/pharmacy/wholesale/challans/:id/e-way-bill/json", wholesalePdfAccess, getDocumentEwbJson("challan"));
  app.post("/api/pharmacy/wholesale/challans/:id/e-way-bill/generate", action("sellWholesale"), postDocumentEwbGenerate("challan"));
  app.post("/api/pharmacy/wholesale/challans/:id/e-way-bill/reconcile", action("sellWholesale"), postDocumentEwbReconcile("challan"));
  app.post("/api/pharmacy/wholesale/challans/:id/e-way-bill/manual", action("sellWholesale"), postDocumentEwbManual("challan"));
  app.post("/api/pharmacy/wholesale/challans/:id/e-way-bill/part-b", action("sellWholesale"), postDocumentEwbPartB("challan"));
  app.post("/api/pharmacy/wholesale/challans/:id/e-way-bill/extend", action("sellWholesale"), postDocumentEwbExtend("challan"));
  app.post("/api/pharmacy/wholesale/challans/:id/e-way-bill/cancel", action("sellWholesale"), postDocumentEwbCancel("challan"));
  app.post("/api/pharmacy/wholesale/challans/:id/convert", action("sellWholesale"), postConvertChallan);
  app.post("/api/pharmacy/wholesale/challans/:id/return", action("sellWholesale"), postReturnChallan);
  app.get("/api/pharmacy/wholesale/products", wholesaleActive, getWholesaleProducts);
  app.get("/api/pharmacy/wholesale/customers", wholesaleActive, getWholesaleCustomers);
  app.get(
    "/api/pharmacy/wholesale/rate-contracts",
    { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["viewWholesale", "sellWholesale", "manageWholesaleParties"])] },
    getWholesaleRateContracts,
  );
  app.put(
    "/api/pharmacy/wholesale/rate-contracts",
    { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["manageWholesaleParties", "overrideWholesalePrice"])] },
    putWholesaleRateContract,
  );
  const {
    savePersistentWholesaleQuote,
    listWholesaleQuotes,
    cancelWholesaleQuote,
    convertWholesaleQuote,
    listStockReservations,
    releaseStockReservation,
    listBackorders,
    updateBackorderStatus,
    acceptPartnerOrder,
    rejectPartnerOrder,
    convertPartnerOrderToInvoice,
  } = await import("../services/PharmacyWholesaleWorkflowService.ts");
  const wholesaleWrite = { preHandler: [...action("sellWholesale").preHandler, requireWholesaleChannel] };
  app.get("/api/pharmacy/wholesale/quotes", wholesaleQuoteAccess, listWholesaleQuotes);
  app.post("/api/pharmacy/wholesale/quotes", wholesaleWrite, savePersistentWholesaleQuote);
  app.post("/api/pharmacy/wholesale/quotes/:id/cancel", wholesaleWrite, cancelWholesaleQuote);
  app.post("/api/pharmacy/wholesale/quotes/:id/convert", action("sellWholesale"), convertWholesaleQuote);
  app.get("/api/pharmacy/wholesale/reservations", wholesaleQuoteAccess, listStockReservations);
  app.post("/api/pharmacy/wholesale/reservations/:id/release", wholesaleWrite, releaseStockReservation);
  app.get("/api/pharmacy/wholesale/backorders", wholesaleQuoteAccess, listBackorders);
  app.post("/api/pharmacy/wholesale/backorders/:id/status", wholesaleWrite, updateBackorderStatus);
  app.post("/api/pharmacy/wholesale/partner-orders/:id/accept", action("sellWholesale"), acceptPartnerOrder);
  app.post("/api/pharmacy/wholesale/partner-orders/:id/reject", action("sellWholesale"), rejectPartnerOrder);
  app.post("/api/pharmacy/wholesale/partner-orders/:id/convert", action("sellWholesale"), convertPartnerOrderToInvoice);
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
  app.post("/api/pharmacy/returns/unlinked-expiry", { preHandler: [...action("processReturn").preHandler, requirePharmacyAction("approveReturn")] }, postUnlinkedExpiryReturn);
  app.get("/api/pharmacy/return-operations/:key", action("viewReturns"), getReturnOperation);
  app.get("/api/pharmacy/returns/:id", action("viewReturns"), getReturn);
  app.get("/api/pharmacy/returns/credit-notes/:id/compliance", action("viewReturns"), getCreditNoteCompliance);
  app.get("/api/pharmacy/returns/credit-notes/:id/e-invoice/json", action("viewReturns"), getCreditNoteEinvoiceJson);
  app.post("/api/pharmacy/returns/credit-notes/:id/e-invoice/generate", action("approveReturn"), postCreditNoteIrn(false));
  app.post("/api/pharmacy/returns/credit-notes/:id/e-invoice/reconcile", action("approveReturn"), postCreditNoteIrnReconcile);
  app.post("/api/pharmacy/returns/credit-notes/:id/e-invoice/manual", action("approveReturn"), postCreditNoteIrn(true));
  app.post("/api/pharmacy/returns/credit-notes/:id/e-invoice/cancel", action("approveReturn"), postCreditNoteIrnCancel);
  const settlementWriteAccess = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["settle", "collect"])] };
  const settlementReadAccess = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["viewSettlements", "viewReturns", "viewWholesale", "sellWholesale"])] };
  const pdcClearHandler = await postCustomerPdcResolution("clear");
  const pdcBounceHandler = await postCustomerPdcResolution("bounce");
  app.post("/api/pharmacy/settlements/beat-collection", settlementWriteAccess, postBeatCollection);
app.post("/api/pharmacy/settlements/:kind", settlementWriteAccess, postPharmacySettlement);
  app.post("/api/pharmacy/customers/:id/pdc/:eventId/clear", settlementWriteAccess, pdcClearHandler);
  app.post("/api/pharmacy/customers/:id/pdc/:eventId/bounce", settlementWriteAccess, pdcBounceHandler);
  app.get("/api/pharmacy/cash-operations/:key", settlementReadAccess, getPharmacySettlementOperation);
  app.get("/api/pharmacy/settlement-parties", settlementReadAccess, listPharmacySettlementParties);
  app.get("/api/pharmacy/refund-invoices", action("viewReturns"), listPharmacyRefundInvoices);
  app.get("/api/pharmacy/invoices/:id/refund-source", action("viewReturns"), getPharmacyRefundSource);
  app.get("/api/pharmacy/suppliers/:id/statement", action("viewPurchases"), getPharmacySupplierStatement);
  app.get("/api/pharmacy/customers/:id/statement", settlementReadAccess, getPharmacyCustomerStatement);
  app.get("/api/pharmacy/customers/:id/statement/pdf", settlementReadAccess, getPharmacyCustomerStatementPdf);
  app.get(
    "/api/pharmacy/financial-notes",
    { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["viewSettlements", "viewReturns", "viewWholesale", "sellWholesale", "viewPurchases"])] },
    getPharmacyFinancialNotes,
  );
  app.post("/api/pharmacy/financial-notes", action("settle"), postPharmacyFinancialNote);
  const financialNoteReadAccess = {
    preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["viewSettlements", "viewReturns", "viewWholesale", "sellWholesale", "viewPurchases"])],
  };
  app.get("/api/pharmacy/financial-notes/:id/compliance", financialNoteReadAccess, getFinancialNoteCompliance);
  app.get("/api/pharmacy/financial-notes/:id/e-invoice/json", financialNoteReadAccess, getFinancialNoteEinvoiceJson);
  app.post("/api/pharmacy/financial-notes/:id/e-invoice/generate", action("settle"), postFinancialNoteIrn(false));
  app.post("/api/pharmacy/financial-notes/:id/e-invoice/reconcile", action("settle"), postFinancialNoteIrnReconcile);
  app.post("/api/pharmacy/financial-notes/:id/e-invoice/manual", action("settle"), postFinancialNoteIrn(true));
  app.post("/api/pharmacy/financial-notes/:id/e-invoice/cancel", action("settle"), postFinancialNoteIrnCancel);
  app.post("/api/pharmacy/opening-balances", action("openingBalances"), postOpeningBalance);
  app.get("/api/pharmacy/opening-balances/:id", action("viewSettlements"), getOpeningBalance);
  app.get("/api/pharmacy/opening-balance-operations/:key", action("viewSettlements"), getOpeningBalanceOperation);
  app.get("/api/pharmacy/locations/:locationId/capabilities", { preHandler: [authenticate, requirePharmacyStaff] }, getPharmacyCapabilities);
  app.get("/api/pharmacy/locations/:locationId/settings", settings, getPharmacySettings);
  app.patch("/api/pharmacy/locations/:locationId/settings", { ...settings, schema: pharmacySettingsSchema }, savePharmacySettings);
  app.get("/api/pharmacy/role-presets", { preHandler: [authenticate, requirePharmacyStaff, checkPermission("ADMINISTRATIVE_GOVERNANCE")] }, getPharmacyRolePresets);
  const configurePharmacyTax = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requirePharmacyAction("manageSettings")] };
  app.get("/api/pharmacy/medicines/:id/recall-impact", configurePharmacyTax, pharmacySaleControlController("impact"));
  app.put("/api/pharmacy/medicines/:id/sale-control", configurePharmacyTax, pharmacySaleControlController("product"));
  app.put("/api/pharmacy/batches/:id/sale-control", configurePharmacyTax, pharmacySaleControlController("batch"));
  const { recordColdChainExcursion } = await import("../services/PharmacyColdChainService.ts");
  app.post("/api/pharmacy/batches/:batchId/cold-chain-excursion", action("receiveStock"), recordColdChainExcursion);
  const { listDpcoCeilings, upsertDpcoCeiling, deactivateDpcoCeiling } = await import("../services/PharmacyDpcoService.ts");
  app.get("/api/pharmacy/dpco-ceilings", action("viewStock"), listDpcoCeilings);
  app.post("/api/pharmacy/dpco-ceilings", configurePharmacyTax, upsertDpcoCeiling);
  app.delete("/api/pharmacy/dpco-ceilings/:id", configurePharmacyTax, deactivateDpcoCeiling);
  const { pharmacyRecallController } = await import("../controllers/pharmacyRecalls.ts");
  app.get("/api/pharmacy/recalls", action("viewStock"), pharmacyRecallController("list"));
  app.get("/api/pharmacy/recalls/:id", action("viewStock"), pharmacyRecallController("read"));
  app.post("/api/pharmacy/recalls", configurePharmacyTax, pharmacyRecallController("initiate"));
  app.post("/api/pharmacy/recalls/:id/notify", configurePharmacyTax, pharmacyRecallController("notify"));
  app.post("/api/pharmacy/recalls/:id/dispose", action("adjustStock"), pharmacyRecallController("dispose"));
  app.post("/api/pharmacy/recalls/:id/close", configurePharmacyTax, pharmacyRecallController("close"));
  const {
    listIpdRequisitions,
    createIpdRequisition,
    issueIpdRequisition,
    recordMarAdministration,
    returnIpdWardStock,
    reconcileIpdDischarge,
    listCrashCarts,
    saveCrashCart,
    consumeCrashCart,
    replenishCrashCart,
  } = await import("../services/PharmacyIpdService.ts");
  const wardSupply = action("wardSupply");
  app.get("/api/pharmacy/ipd/requisitions", wardSupply, listIpdRequisitions);
  app.post("/api/pharmacy/ipd/requisitions", wardSupply, createIpdRequisition);
  app.post("/api/pharmacy/ipd/requisitions/:id/issue", wardSupply, issueIpdRequisition);
  app.post("/api/pharmacy/ipd/requisitions/:id/mar", wardSupply, recordMarAdministration);
  app.post("/api/pharmacy/ipd/requisitions/:id/return", { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["wardSupply", "processReturn"])] }, returnIpdWardStock);
  app.post("/api/pharmacy/ipd/discharge-reconcile", wardSupply, reconcileIpdDischarge);
  app.get("/api/pharmacy/ipd/crash-carts", wardSupply, listCrashCarts);
  app.post("/api/pharmacy/ipd/crash-carts", wardSupply, saveCrashCart);
  app.post("/api/pharmacy/ipd/crash-carts/:id/consume", wardSupply, consumeCrashCart);
  app.post("/api/pharmacy/ipd/crash-carts/:id/replenish", wardSupply, replenishCrashCart);
  const { quotePharmacyInsuranceSplit, submitPharmacyInsuranceClaim, listPharmacyClaims, adjudicatePharmacyClaim } = await import("../services/PharmacyInsuranceService.ts");
  app.post("/api/pharmacy/insurance/split-quote", action("sell"), quotePharmacyInsuranceSplit);
  app.get("/api/pharmacy/insurance/claims", action("viewSales"), listPharmacyClaims);
  app.post("/api/pharmacy/insurance/claims", action("sell"), submitPharmacyInsuranceClaim);
  app.post("/api/pharmacy/insurance/claims/:id/adjudicate", { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["collect", "sell"])] }, adjudicatePharmacyClaim);
  const {
    listCourierShipments,
    createCourierShipment,
    createDarkStoreWavePick,
    verifyPackShipment,
    handoverShipment,
    resolveShipmentFailure,
    handleCourierWebhook,
  } = await import("../services/PharmacyCourierService.ts");
  app.get("/api/pharmacy/courier/shipments", action("viewSales"), listCourierShipments);
  app.post("/api/pharmacy/courier/shipments", action("sell"), createCourierShipment);
  app.post("/api/pharmacy/courier/wave-pick", action("sell"), createDarkStoreWavePick);
  app.post("/api/pharmacy/courier/shipments/:id/pack-verify", action("sell"), verifyPackShipment);
  app.post("/api/pharmacy/courier/shipments/:id/handover", action("sell"), handoverShipment);
  app.post("/api/pharmacy/courier/shipments/:id/resolve-failure", action("sell"), resolveShipmentFailure);
  app.post("/api/public/pharmacy-courier/webhook", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, handleCourierWebhook);
  const { listFranchiseAgreements, saveFranchiseAgreement, computeFranchiseRoyaltySummary, reconcileFranchiseRoyalty } = await import("../services/PharmacyFranchiseService.ts");
  app.get("/api/pharmacy/franchise/agreements", action("viewReports"), listFranchiseAgreements);
  app.post("/api/pharmacy/franchise/agreements", configurePharmacyTax, saveFranchiseAgreement);
  app.post("/api/pharmacy/franchise/royalty-summary", action("viewReports"), computeFranchiseRoyaltySummary);
  app.post("/api/pharmacy/franchise/royalty-reconcile", { preHandler: [...action("viewReports").preHandler, requirePharmacyAction("manageSettings")] }, reconcileFranchiseRoyalty);
  app.get("/api/pharmacy/tax-engine/preview", action("viewSales"), async (req, reply) => {
    const q = (req.query || {}) as { countryCode?: string; currency?: string; netMinorUnits?: string; taxRateBps?: string };
    const { calculateInternationalTax } = await import("../utilities/internationalTaxEngine.ts");
    const result = calculateInternationalTax({
      countryCode: q.countryCode || "IN",
      currency: q.currency || "INR",
      netMinorUnits: Number(q.netMinorUnits || 0),
      taxRateBps: Number(q.taxRateBps || 0),
    });
    return reply.send({ success: true, data: result });
  });
  const {
    configureMedicineSpecialtyProfile,
    listCompoundingFormulas,
    createCompoundingFormula,
    produceCompoundingBatch,
    listLtcCycles,
    recordLtcCycle,
  } = await import("../services/PharmacySpecialtyService.ts");
  app.post("/api/pharmacy/specialty/medicines/:id/profile", action("manageCatalog"), configureMedicineSpecialtyProfile);
  app.get("/api/pharmacy/specialty/compounding", action("viewStock"), listCompoundingFormulas);
  app.post("/api/pharmacy/specialty/compounding", action("manageCatalog"), createCompoundingFormula);
  app.post("/api/pharmacy/specialty/compounding/:id/produce", action("manageCatalog"), produceCompoundingBatch);
  app.get("/api/pharmacy/specialty/ltc-cycles", action("viewSales"), listLtcCycles);
  app.post("/api/pharmacy/specialty/ltc-cycles", action("sell"), recordLtcCycle);
  const {
    receiveConsignmentInward,
    dispatchConsignmentOutward,
    settleConsignmentCommission,
    getConsignmentCustodyReport,
  } = await import("../services/PharmacyConsignmentService.ts");
  app.post("/api/pharmacy/consignment/inward", action("receiveStock"), receiveConsignmentInward);
  app.post("/api/pharmacy/consignment/outward", { preHandler: [...action("sellWholesale").preHandler, requireWholesaleChannel] }, dispatchConsignmentOutward);
  app.post("/api/pharmacy/consignment/settle-commission", action("managePurchases"), settleConsignmentCommission);
  app.get("/api/pharmacy/consignment/report", action("viewStock"), getConsignmentCustodyReport);
  const { ingestB2bExchangeMessage, listB2bExchangeMessages } = await import("../services/PharmacyB2bExchangeService.ts");
  app.post("/api/pharmacy/b2b-exchange/ingest", action("managePurchases"), ingestB2bExchangeMessage);
  app.get("/api/pharmacy/b2b-exchange/messages", action("viewPurchases"), listB2bExchangeMessages);
  const {
    configureInternationalTaxProfile,
    quoteInternationalCheckout,
    issueInternationalCheckout,
    refundInternationalInvoice,
    getInternationalTaxReport,
  } = await import("../services/PharmacyInternationalService.ts");
  app.post("/api/pharmacy/international/profile", configurePharmacyTax, configureInternationalTaxProfile);
  app.post("/api/pharmacy/international/quote", action("sell"), quoteInternationalCheckout);
  app.post("/api/pharmacy/international/checkout", action("sell"), issueInternationalCheckout);
  app.post("/api/pharmacy/international/refund", action("processReturn"), refundInternationalInvoice);
  app.get("/api/pharmacy/international/reports/tax-summary", action("viewReports"), getInternationalTaxReport);
  const devicePath = "/api/pharmacy/locations/:locationId/offline-device";
  app.get("/api/pharmacy/locations/:locationId/counter-availability", action("sell"), getPharmacyCounterAvailability);
  app.get("/api/pharmacy/locations/:locationId/offline-authority", action("viewSales"), getOfflineAuthority);
  app.get("/api/pharmacy/locations/:locationId/offline-authority/:authorityId/snapshot/:page", action("viewSales"), getOfflineSnapshotPage);
  const authorityPath = "/api/pharmacy/locations/:locationId/offline-authority";
  app.get(`${authorityPath}/:authorityId/grant`, action("viewSales"), offlineCheckoutController("grant"));
  app.get(`${authorityPath}/:authorityId/lan-seed`, action("viewSales"), getOfflineLanSeed);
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
  app.get("/api/pharmacy/compliance-gateway", configurePharmacyTax, pharmacyComplianceGatewayController(false));
  app.put("/api/pharmacy/compliance-gateway", configurePharmacyTax, pharmacyComplianceGatewayController(true));
  app.get("/api/pharmacy/compliance-gateway/capabilities", configurePharmacyTax, getPharmacyComplianceGatewayCapabilities);
  app.get("/api/pharmacy/compliance-gateway/status", configurePharmacyTax, getPharmacyComplianceGatewayStatus);
  app.post("/api/pharmacy/compliance-gateway/test", configurePharmacyTax, postPharmacyComplianceGatewayTest);
  app.post("/api/pharmacy/compliance-gateway/reset-session", configurePharmacyTax, postPharmacyComplianceGatewayResetSession);
  app.put("/api/pharmacy/medicines/:id/tax-classification", { ...configurePharmacyTax, schema: medicineTaxReviewSchema }, reviewMedicineTax);
  app.get("/api/pharmacy/locations/:locationId/members", configurePharmacyTax, getPharmacyLocationMembers);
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
  app.get("/api/pharmacy/gst/gstr3b", action("viewReports"), getGstr3bPrep);
  app.post("/api/pharmacy/gst/gstr3b/export", action("viewReports"), postGstr3bJsonExport);
  app.post("/api/pharmacy/gst/gstr3b/tally-export", action("viewReports"), postGstr3bTallyExport);
  app.get("/api/pharmacy/gst/reconciliation", action("viewReports"), getGstReconciliation);
  app.get("/api/pharmacy/accounting/periods", action("viewReports"), getAccountingPeriods);
  app.post("/api/pharmacy/accounting/periods/close", { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requirePharmacyAction("manageSettings")] }, postCloseAccountingPeriod);
  app.post("/api/pharmacy/accounting/periods/:periodKey/reopen", configurePharmacyTax, postReopenAccountingPeriod);
  app.post("/api/pharmacy/accounting/periods/:periodKey/filing-ack", { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requirePharmacyAction("manageSettings")] }, postRecordFilingAck);
  app.post("/api/pharmacy/accounting/fy/close-carry-forward", configurePharmacyTax, postFyCloseAndCarryForward);
  app.get("/api/pharmacy/medicines/:id/batches", action("viewStock"), getMedicineBatches);
  app.get("/api/pharmacy/expiring", action("viewStock"), getExpiringMedicinesController);
}
