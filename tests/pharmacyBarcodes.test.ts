import crypto from "node:crypto";
import mongoose from "mongoose";
import { beforeAll, describe, expect, it } from "vitest";
import { app } from "../index.ts";
import { Medicine } from "../models/Medicine.ts";
import { MedicineBatch } from "../models/MedicineBatch.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";

beforeAll(async () => {
  await app.ready();
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));
});

describe("Pharmacy barcode management and quick manual counter product", () => {
  it("generates unique store barcodes, links explicit barcodes with duplicate protection, and filters missing barcodes", async () => {
    const f = await pharmacyRetailFixture([
      "MANAGE_ORGANIZATION",
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_MANAGE_CATALOG",
      "PHARMACY_SELL",
    ]);
    const uncoded = await Medicine.create({
      locationId: f.locationId,
      name: "Uncoded dressing",
      genericName: "Sterile cotton",
      stockQuantity: 0,
      price: 25,
      scheduleType: "general",
    });

    const missingBefore = await app.inject({
      method: "GET",
      url: `/api/medicines?locationId=${f.locationId}&barcodeFilter=missing`,
      headers: f.headers,
    });
    expect(missingBefore.statusCode).toBe(200);
    expect(missingBefore.json().data.map((m: { id: string }) => m.id)).toContain(uncoded.id);

    const generate = await app.inject({
      method: "POST",
      url: "/api/pharmacy/barcodes/assign",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        medicineIds: [f.medicine.id, uncoded.id],
        prefix: "EKV",
      },
    });
    expect(generate.statusCode, generate.body).toBe(200);
    expect(generate.json().data.assigned).toHaveLength(2);
    const assignedCode = generate.json().data.assigned[0].barcodes[0] as string;
    expect(assignedCode).toMatch(/^EKV\d{8}$/);

    // Duplicate check: cannot assign another product's barcode to uncoded product
    const conflict = await app.inject({
      method: "POST",
      url: "/api/pharmacy/barcodes/assign",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        medicineId: f.medicine.id,
        barcode: generate.json().data.assigned[1].barcodes[0],
        mode: "primary",
      },
    });
    expect(conflict.statusCode).toBe(409);

    const missingAfter = await app.inject({
      method: "GET",
      url: `/api/medicines?locationId=${f.locationId}&barcodeFilter=missing`,
      headers: f.headers,
    });
    expect(missingAfter.statusCode).toBe(200);
    expect(missingAfter.json().data).toHaveLength(0);
  });

  it("creates an audited quick manual product with opening stock and review and finds sales invoices by product barcode", async () => {
    const f = await pharmacyRetailFixture([
      "MANAGE_ORGANIZATION",
      "PHARMACY_VIEW_STOCK",
      "PHARMACY_MANAGE_CATALOG",
      "PHARMACY_RECEIVE_STOCK",
      "PHARMACY_VIEW_COST",
      "PHARMACY_SELL",
      "PHARMACY_COLLECT_PAYMENT",
      "PHARMACY_VIEW_SALES",
    ]);

    const idempotencyKey = crypto.randomUUID();
    const createRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quick-product",
      headers: { ...f.headers, "idempotency-key": idempotencyKey },
      payload: {
        locationId: f.locationId,
        name: "Manual Bandage 10cm",
        genericName: "Elastic Bandage",
        barcode: "0099887766",
        price: 40,
        hsnCode: "3005",
        gstRate: 5,
        taxTreatment: "taxable",
        unitDefinition: { baseUnit: "piece", packUnit: "pack", unitsPerPack: 1 },
        initialBatch: {
          batchNumber: "MAN-B1",
          expiry: { precision: "month", value: "2099-12" },
          packs: 5,
          looseUnits: 0,
          purchaseTotalPaise: 12_000,
          mrpPaise: 4500,
        },
        approveForSale: true,
        reviewReference: "Pack label checked at counter",
      },
    });
    expect(createRes.statusCode, createRes.body).toBe(201);
    const created = createRes.json().data;
    expect(created.counterProduct.eligible).toBe(true);
    expect(created.counterProduct.stockQuantity).toBe(5);
    expect(created.counterProduct.barcodes).toEqual(["0099887766"]);

    expect(await MedicineBatch.countDocuments({ medicineId: created.medicine.id })).toBe(1);
    expect(await StockMovement.countDocuments({ medicineId: created.medicine.id, kind: "receipt" })).toBe(1);

    // Can look up immediately by barcode, quote + sell, and find the invoice by barcode
    const lookupRes = await app.inject({
      method: "GET",
      url: `/api/pharmacy/sales/products?locationId=${f.locationId}&barcode=0099887766`,
      headers: f.headers,
    });
    expect(lookupRes.statusCode, lookupRes.body).toBe(200);
    expect(lookupRes.json().data.items.map((item: { id: string }) => item.id)).toContain(created.medicine.id);

    const quoteRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales/quote",
      headers: f.headers,
      payload: {
        locationId: f.locationId,
        lines: [{
          lineId: crypto.randomUUID(),
          medicineId: created.medicine.id,
          quantity: 1,
          expectedUnitVersion: created.counterProduct.unitVersion ?? 1,
          discountPaise: 0,
        }],
      },
    });
    expect(quoteRes.statusCode, quoteRes.body).toBe(200);
    const issueInput = quoteRes.json().data.issueInput;
    const totalPaise = issueInput.expectedTotalPaise as number;
    expect(totalPaise).toBeGreaterThan(0);

    const saleKey = crypto.randomUUID();
    const saleRes = await app.inject({
      method: "POST",
      url: "/api/pharmacy/sales",
      headers: { ...f.headers, "idempotency-key": saleKey },
      payload: {
        ...issueInput,
        payment: {
          locationId: f.locationId,
          expectedPaymentRevision: 0,
          expectedBalancePaise: totalPaise,
          manualConfirmed: true,
          cashTenderedPaise: totalPaise,
          entries: [{
            componentId: crypto.randomUUID(),
            amountPaise: totalPaise,
            paymentMethod: "cash",
          }],
        },
      },
    });
    expect(saleRes.statusCode, saleRes.body).toBe(201);

    const invoiceSearch = await app.inject({
      method: "GET",
      url: `/api/pharmacy/invoices?locationId=${f.locationId}&search=0099887766`,
      headers: f.headers,
    });
    expect(invoiceSearch.statusCode, invoiceSearch.body).toBe(200);
    expect(invoiceSearch.json().data.items).toHaveLength(1);
    expect(invoiceSearch.json().data.items[0].id).toBe(saleRes.json().data.invoiceId);
  });
});
