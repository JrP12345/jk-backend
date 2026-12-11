import { beforeAll, expect, it } from "vitest";
import { app } from "../index.ts";
import { Medicine } from "../models/Medicine.ts";
import { StockMovement } from "../models/StockMovement.ts";
import { pharmacyRetailFixture } from "./helpers/pharmacyRetailFixture.ts";

beforeAll(async () => { await app.ready(); });

it("matches branch barcode lists and rejects stale batch and price spreadsheet updates", async () => {
  const f = await pharmacyRetailFixture(["MANAGE_ORGANIZATION", "MANAGE_MEDICINES"]);
  const other = await pharmacyRetailFixture();
  const scope = { locationId: f.locationId };
  const seed = { name: "Repeat item", genericName: "Synthetic", barcodes: ["0001"], price: 10, stockQuantity: 0, scheduleType: "general" as const };
  const [product] = await Promise.all([Medicine.create({ ...scope, ...seed }), Medicine.create({ ...seed, locationId: other.locationId })]);
  const configured = await app.inject({ method: "PATCH", url: `/api/pharmacy/locations/${f.locationId}/settings`, headers: f.headers,
    payload: { enabled: true, inventoryMode: "billing_only", expectedRevision: 0, reviewReference: "Synthetic repeat-delivery branch" } });
  expect(configured.statusCode, configured.body).toBe(200);
  const matches = await app.inject({ method: "GET", url: `/api/medicines?locationId=${f.locationId}&barcodes=0001&barcodes=OTHER`, headers: f.headers });
  expect(matches.statusCode, matches.body).toBe(200);
  const [original] = matches.json().data;
  expect(matches.json().data.map((row: { id: string }) => row.id)).toEqual([product.id]);
  const changes = (expectedCatalogueUpdatedAt: string, fields: object) => app.inject({ method: "PUT", url: `/api/medicines/${product.id}`, headers: f.headers,
    payload: { ...scope, expectedCatalogueUpdatedAt, ...fields } });
  const before = await StockMovement.countDocuments(scope);
  const batch = await changes(original.updatedAt, { billingSupply: { batchNumber: "CHECKED-BATCH", expiry: { precision: "month", value: "2099-12" }, mrpPaise: 1200 } });
  expect(batch.statusCode, batch.body).toBe(200);
  const stale = await changes(original.updatedAt, { price: 11 });
  expect(stale.statusCode, stale.body).toBe(409);
  const revision = batch.json().data.updatedAt;
  const above = await changes(revision, { price: 13 });
  expect(above.statusCode, above.body).toBe(409);
  const price = await changes(revision, { price: 11 });
  expect(price.statusCode, price.body).toBe(200);
  expect(price.json().data).toMatchObject({ price: 11, stockQuantity: 0, billingSupply: { batchNumber: "CHECKED-BATCH" } });
  expect(await StockMovement.countDocuments(scope)).toBe(before);
});
