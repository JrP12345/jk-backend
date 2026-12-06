import type { FastifyInstance } from "fastify";
import { authenticate } from "../middleware/auth.ts";
import { invoiceExtractionController } from "../controllers/pharmacyInvoiceExtraction.ts";
import { getSupplierRates } from "../controllers/pharmacySupplierRates.ts";
import { getExpiryReturnPreparation } from "../controllers/pharmacyExpiryReturns.ts";
import { requirePharmacyStaff, requirePharmacyAction, requireAnyPharmacyAction } from "../middleware/pharmacyGuard.ts";
import { requireModule } from "../middleware/moduleGuard.ts";
import { listPharmacyParties, listPharmacyPurchases, listPharmacyPurchaseProducts, readPharmacyParty, readPharmacyPartyWholesaleEligibility, readPharmacyPurchase, writePharmacyParty, writePharmacyPurchase, postPurchase, receivePurchase, recoverPurchase, listPurchaseReceipts, getSupplierContracts, putSupplierContract, postPurchaseVarianceDecision } from "../controllers/pharmacyPurchases.ts";
import {
  readSupplierReturnSource,
  previewSupplierReturn,
  postSupplierReturn,
  postUnlinkedSupplierReturn,
  recoverSupplierReturn,
  getSupplierReturnCompliance,
  putSupplierReturnDispatch,
  getSupplierReturnEwbJson,
  postSupplierReturnEwbGenerate,
  postSupplierReturnEwbReconcile,
  postSupplierReturnEwbManual,
  postSupplierReturnEwbPartB,
  postSupplierReturnEwbExtend,
  postSupplierReturnEwbCancel,
} from "../controllers/pharmacyPurchaseReturns.ts";
import { purchaseCsvInspection, purchaseCsvPreview, purchaseCsvRemember } from "../controllers/pharmacyPurchaseCsv.ts";
import { listPharmacyShortbook, savePharmacyShortbook } from "../controllers/pharmacyShortbook.ts";
import { purchaseOrderController } from "../controllers/pharmacyPurchaseOrders.ts";
import { supplierCollaborationController as supplierController } from "../controllers/pharmacySupplierCollaboration.ts";
import { getInwardChallans, postInwardChallan, postReconcileInwardChallan } from "../controllers/pharmacyInwardChallans.ts";
import {
  getPharmacyItc,
  postGstr2bMatch,
  postSampleItcReversal,
  getRule37Monitor,
  postItcAdjustment,
} from "../controllers/pharmacyItc.ts";
import { listPartnerOrders, managePartnerLink, pushOrderToPartner } from "../services/PharmacyCrossOrgService.ts";
export default async function pharmacyPurchaseRoutes(app: FastifyInstance) {
  const view = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requirePharmacyAction("viewPurchases")] };
  const manage = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requirePharmacyAction("managePurchases")] };
  app.get("/api/pharmacy/supplier-rates", { preHandler: [...view.preHandler, requirePharmacyAction("viewCost")] }, getSupplierRates);
  app.get("/api/pharmacy/supplier-contracts", { preHandler: [...view.preHandler, requirePharmacyAction("viewCost")] }, getSupplierContracts);
  app.put("/api/pharmacy/supplier-contracts", manage, putSupplierContract);
  app.post("/api/pharmacy/purchases/:id/variance-decision", { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requirePharmacyAction("approvePurchaseVariance")] }, postPurchaseVarianceDecision);
  app.post("/api/pharmacy/invoice-extractions", { ...manage, bodyLimit: 6 * 1024 * 1024, config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, invoiceExtractionController(true));
  app.get("/api/pharmacy/invoice-extractions/:key", manage, invoiceExtractionController());
  app.get("/api/pharmacy/purchase-orders/:id/collaboration", view, supplierController("supplierCollaboration"));
  app.post("/api/pharmacy/purchase-orders/:id/supplier-link", manage, supplierController("manageSupplierLink"));
  app.post("/api/pharmacy/purchase-orders/:id/supplier-email", { ...manage, config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, supplierController("emailSupplierLink"));
  app.post("/api/pharmacy/purchase-orders/:id/documents", { ...manage, bodyLimit: 6 * 1024 * 1024 }, supplierController("uploadSupplierDocument"));
  app.get("/api/pharmacy/purchase-orders/:id/document-download", view, supplierController("supplierDocumentDownload"));
  app.get("/api/pharmacy/suppliers/:id/archive", view, supplierController("supplierArchive"));
  const publicOptions = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };
  app.post("/api/public/pharmacy-supplier-order/read", publicOptions, supplierController("readPublicSupplierOrder", true));
  app.post("/api/public/pharmacy-supplier-order/respond", publicOptions, supplierController("respondPublicSupplierOrder", true));
  app.post("/api/public/pharmacy-supplier-order/documents", { bodyLimit: 6 * 1024 * 1024, config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, supplierController("uploadSupplierDocument", true));
  app.post("/api/public/pharmacy-supplier-order/document-download", publicOptions, supplierController("supplierDocumentDownload", true));
  app.get("/api/pharmacy/purchase-orders", view, purchaseOrderController("list"));
  app.get("/api/pharmacy/purchase-order-commands/:key", view, purchaseOrderController("recover"));
  app.get("/api/pharmacy/purchase-orders/:id", view, purchaseOrderController("read"));
  app.get("/api/pharmacy/purchase-orders/:id/history", view, purchaseOrderController("history"));
  app.post("/api/pharmacy/purchase-orders", manage, purchaseOrderController("save"));
  app.put("/api/pharmacy/purchase-orders/:id", manage, purchaseOrderController("save"));
  app.post("/api/pharmacy/purchase-orders/:id/actions", manage, purchaseOrderController("action"));
  app.get("/api/pharmacy/shortbook", view, listPharmacyShortbook);
  app.put("/api/pharmacy/shortbook/:medicineId", manage, savePharmacyShortbook);
  const viewParties = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["viewPurchases", "viewWholesale", "manageWholesaleParties"])] };
  const manageParties = { preHandler: [authenticate, requirePharmacyStaff, requireModule("pharmacy"), requireAnyPharmacyAction(["managePurchases", "manageWholesaleParties"])] };
  app.get("/api/pharmacy/parties", viewParties, listPharmacyParties);
  app.get("/api/pharmacy/parties/:id", viewParties, readPharmacyParty);
  app.get("/api/pharmacy/parties/:id/wholesale-eligibility", viewParties, readPharmacyPartyWholesaleEligibility);
  app.post("/api/pharmacy/parties", manageParties, writePharmacyParty);
  app.put("/api/pharmacy/parties/:id", manageParties, writePharmacyParty);
  app.get("/api/pharmacy/purchases", view, listPharmacyPurchases);
  app.get("/api/pharmacy/purchase-products", view, listPharmacyPurchaseProducts);
  app.post("/api/pharmacy/purchase-csv/inspect", manage, purchaseCsvInspection);
  app.post("/api/pharmacy/purchase-csv/preview", manage, purchaseCsvPreview);
  app.put("/api/pharmacy/purchase-csv/profile", manage, purchaseCsvRemember);
  app.get("/api/pharmacy/purchases/:id", view, readPharmacyPurchase);
  app.post("/api/pharmacy/purchases", manage, writePharmacyPurchase);
  app.put("/api/pharmacy/purchases/:id", manage, writePharmacyPurchase);
  app.post("/api/pharmacy/purchases/:id/post", manage, postPurchase);
  app.post("/api/pharmacy/purchases/:id/receipts", { preHandler: [...manage.preHandler, requirePharmacyAction("receiveStock")] }, receivePurchase);
  app.get("/api/pharmacy/purchases/:id/receipts", view, listPurchaseReceipts);
  app.get("/api/pharmacy/purchases/:id/operations/:kind/:key", view, recoverPurchase);
  app.get("/api/pharmacy/purchases/:id/return-source", view, readSupplierReturnSource);
  const returns = { preHandler: [...view.preHandler, requirePharmacyAction("processReturn")] };
  app.get("/api/pharmacy/expiry-return-preparation", returns, getExpiryReturnPreparation);
  app.post("/api/pharmacy/purchases/:id/returns/quote", returns, previewSupplierReturn);
  app.post("/api/pharmacy/purchases/:id/returns", returns, postSupplierReturn);
  app.post("/api/pharmacy/purchases/unlinked-returns", returns, postUnlinkedSupplierReturn);
  app.get("/api/pharmacy/purchase-return-operations/:key", view, recoverSupplierReturn);
  app.get("/api/pharmacy/purchase-returns/:id/compliance", view, getSupplierReturnCompliance);
  app.put("/api/pharmacy/purchase-returns/:id/dispatch", returns, putSupplierReturnDispatch);
  app.get("/api/pharmacy/purchase-returns/:id/e-way-bill/json", view, getSupplierReturnEwbJson);
  app.post("/api/pharmacy/purchase-returns/:id/e-way-bill/generate", returns, postSupplierReturnEwbGenerate);
  app.post("/api/pharmacy/purchase-returns/:id/e-way-bill/reconcile", returns, postSupplierReturnEwbReconcile);
  app.post("/api/pharmacy/purchase-returns/:id/e-way-bill/manual", returns, postSupplierReturnEwbManual);
  app.post("/api/pharmacy/purchase-returns/:id/e-way-bill/part-b", returns, postSupplierReturnEwbPartB);
  app.post("/api/pharmacy/purchase-returns/:id/e-way-bill/extend", returns, postSupplierReturnEwbExtend);
  app.post("/api/pharmacy/purchase-returns/:id/e-way-bill/cancel", returns, postSupplierReturnEwbCancel);
  app.get("/api/pharmacy/inward-challans", view, getInwardChallans);
  app.post("/api/pharmacy/inward-challans", { preHandler: [...manage.preHandler, requirePharmacyAction("receiveStock")] }, postInwardChallan);
  app.post("/api/pharmacy/inward-challans/:id/reconcile", manage, postReconcileInwardChallan);
  app.get("/api/pharmacy/itc", view, getPharmacyItc);
  app.get("/api/pharmacy/itc/rule37-monitor", view, getRule37Monitor);
  app.post("/api/pharmacy/itc/adjustment", manage, postItcAdjustment);
  app.post("/api/pharmacy/itc/sample-reversal", manage, postSampleItcReversal);
  app.post("/api/pharmacy/itc/gstr2b-match", manage, postGstr2bMatch);
  app.post("/api/pharmacy/partner-links", manageParties, managePartnerLink);
  app.post("/api/pharmacy/purchase-orders/:id/push-to-partner", manage, pushOrderToPartner);
  app.get("/api/pharmacy/wholesale/partner-orders", viewParties, listPartnerOrders);
}
