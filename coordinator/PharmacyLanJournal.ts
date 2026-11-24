import crypto, { type KeyObject } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { existsSync, openSync, writeFileSync, fsyncSync, closeSync, readFileSync } from "node:fs";
import { buildOfflinePharmacyDocument, offlineEvidenceCanonical as canonical, type OfflineDocumentIssuer, type OfflineDocumentProduct, type OfflineDocumentLot } from "../utilities/pharmacyOfflineDocument.ts";
import { PHARMACY_CALCULATION_ENGINE_SHA256 } from "../utilities/pharmacyCalculationVersion.ts";
import { PHARMACY_OFFLINE_DOCUMENT_SHA256 } from "../utilities/pharmacyOfflineDocumentVersion.ts";
import { validPharmacyInvoiceNumber, pharmacyNumberPrefix } from "../utilities/pharmacyInvoiceNumberFormat.ts";
type PublicJwk = crypto.JsonWebKeyInput["key"];

/** Internal durable journal only. No network endpoint accepts this seed. The
 * deployment layer must independently verify cloud preparation and cashier
 * delegations before provisioning; this module does not mint that authority.
 * node:sqlite API: https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html
 */
export interface LanOperator {
  id: string; counterId: string; actorId: string; shiftId: string; drawerCode: string;
  validFrom: string; validUntil: string; permitDigest: string; publicKey: PublicJwk;
}
export interface LanProduct extends OfflineDocumentProduct { stockQuantity: number; stockRevision: number; lotIds: string[] }
export interface LanLot extends OfflineDocumentLot { revision: number }
export interface LanJournalSeed {
  authorityId: string; organizationId: string; locationId: string; deviceId: string; enrollmentId: string; manifestDigest: string;
  coordinatorPublicKey: PublicJwk; calculationEngineSha256: string; documentEngineSha256: string;
  validFrom: string; validUntil: string;
  lease: { prefix: string; financialYear: string; first: number; last: number; digits: number;
    format: { version: 1; prefixTemplate: string; digits: number; resetPolicy: "continuous" | "financial_year"; configurationRevision: number } };
  issuer: OfflineDocumentIssuer; issuerRevision: number; issuerReviewReference: string;
  operators: LanOperator[]; products: LanProduct[]; lots: LanLot[];
}
export interface LanSaleIntent {
  commandId: string; operatorId: string; counterId: string; expectedTotalPaise: number; cashTenderedPaise: number;
  invoiceDiscountPaise: number; roundOffPaise: number; manualConfirmed: true;
  lines: { lineId: string; medicineId: string; quantity: number; expectedUnitVersion: number; discountPaise: number }[];
}
interface Head extends Omit<LanJournalSeed, "products" | "lots"> {
  version: 1; originDigest: string; seedDigest: string; nextSequence: number; lastDigest: string | null; lastIssuedAt: string | null;
  acknowledgedSequence: number; revoked: string[]; stop: LanStop | null;
}
export interface LanReceipt {
  version: 1; purpose: "ekavyu.pharmacy.lan-receipt.v1"; authorityId: string; manifestDigest: string; sequence: number; previousDigest: string | null;
  calculationEngineSha256: string; documentEngineSha256: string; enrollmentId: string;
  scope: { organizationId: string; locationId: string; deviceId: string }; operator: LanOperator;
  intent: LanSaleIntent; operatorProof: string; requestDigest: string;
  invoice: ReturnType<typeof buildOfflinePharmacyDocument> & { invoiceNumber: string; numberingVersion: 3; invoiceSeries: string; numberingSnapshot: LanJournalSeed["lease"]["format"] & { prefix: string; sequence: number } };
  lines: { lineId: string; medicineId: string; discountPaise: number; allocations: { lotId: string; quantity: number; expectedRevision: number }[] }[];
  stock: { lotId: string; before: number; after: number; revision: number }[];
  products: { medicineId: string; before: number; after: number; revision: number }[];
  payment: { shiftId: string; drawerCode: string; collectedPaise: number; cashTenderedPaise: number; changePaise: number; manualConfirmed: true; evidenceMode: "staff_confirmed_manual" };
}
export interface StoredLanReceipt { receipt: LanReceipt; digest: string; coordinatorProof: string }
export interface LanStop { authorityId: string; sequence: number; lastDigest: string | null; stoppedAt: string; commandId: string; reviewReference: string; proof: string }
type Sealed = { version: 1; nonce: string; ciphertext: string; tag: string };
const hash = (value: unknown) => crypto.createHash("sha256").update(canonical(value)).digest("hex");
const id = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
const reference = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{8,100}$/.test(value);
const whole = (value: unknown, minimum = 0): value is number => Number.isSafeInteger(value) && Number(value) >= minimum && Number(value) < Number.MAX_SAFE_INTEGER;
const instant = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const text = (value: unknown) => typeof value === "string" && value.trim().length >= 3 && value.length <= 500 && !/[\p{Cc}\p{Cf}]/u.test(value);
const fail = (message: string): never => { throw new Error(message); };
const publicKey = (key: PublicJwk) => {
  if (!key || key.kty !== "EC" || key.crv !== "P-256" || key.d || typeof key.x !== "string" || typeof key.y !== "string") return fail("A public P-256 key is required");
  return crypto.createPublicKey({ key, format: "jwk" });
};
export const lanIntentMessage = (authorityId: string, intent: LanSaleIntent) => `ekavyu.pharmacy.lan-intent.v1\n${authorityId}\n${canonical(intent)}`;
export const lanReceiptMessage = (authorityId: string, digest: string) => `ekavyu.pharmacy.lan-receipt.v1\n${authorityId}\n${digest}`;
const signature = (key: KeyObject, message: string) => crypto.sign("sha256", Buffer.from(message), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
function intentValue(value: LanSaleIntent) {
  if (!value || Object.keys(value).some(field => !["commandId", "operatorId", "counterId", "expectedTotalPaise", "cashTenderedPaise", "invoiceDiscountPaise", "roundOffPaise", "lines", "manualConfirmed"].includes(field)) || !reference(value.commandId) || !reference(value.operatorId) || !reference(value.counterId) || !whole(value.expectedTotalPaise) || !whole(value.cashTenderedPaise) || !whole(value.invoiceDiscountPaise) || !Number.isSafeInteger(value.roundOffPaise) || Math.abs(value.roundOffPaise) > 100 || value.manualConfirmed !== true || !Array.isArray(value.lines) || !value.lines.length || value.lines.length > 100) fail("Review the original cash-sale intent and bounded quantities");
  const products = new Set(), lines = new Set();
  for (const row of value.lines) {
    if (!row || Object.keys(row).some(field => !["lineId", "medicineId", "quantity", "expectedUnitVersion", "discountPaise"].includes(field)) || !reference(row.lineId) || lines.has(row.lineId) || !id(row.medicineId) || products.has(row.medicineId) || !whole(row.quantity, 1) || !whole(row.expectedUnitVersion, 1) || !whole(row.discountPaise)) fail("Review each unique medicine, unit version and positive whole quantity");
    lines.add(row.lineId); products.add(row.medicineId);
  }
  if (Buffer.byteLength(canonical(value)) > 65536) fail("Sale intent exceeds its supported bound");
}
function seedValue(seed: LanJournalSeed) {
  if (!seed || !reference(seed.authorityId) || !id(seed.organizationId) || !id(seed.locationId) || !reference(seed.deviceId) || !reference(seed.enrollmentId) || !/^[a-f0-9]{64}$/.test(seed.manifestDigest) || !instant(seed.validFrom) || !instant(seed.validUntil) || seed.validUntil <= seed.validFrom || Date.parse(seed.validUntil) - Date.parse(seed.validFrom) > 86400000 || seed.calculationEngineSha256 !== PHARMACY_CALCULATION_ENGINE_SHA256 || seed.documentEngineSha256 !== PHARMACY_OFFLINE_DOCUMENT_SHA256 || !whole(seed.lease?.first, 1) || !whole(seed.lease.last, seed.lease.first) || seed.lease.last - seed.lease.first >= 1000 || !whole(seed.lease.digits, 1) || seed.lease.digits > 12 || seed.lease.digits !== seed.lease.format?.digits || !whole(seed.lease.format.configurationRevision) || !["continuous", "financial_year"].includes(seed.lease.format.resetPolicy) || seed.lease.format.version !== 1 || !Array.isArray(seed.operators) || !seed.operators.length || seed.operators.length > 100 || !Array.isArray(seed.products) || !seed.products.length || seed.products.length > 10000 || !Array.isArray(seed.lots) || !seed.lots.length || seed.lots.length > 50000) fail("Verified prepared branch scope, engines and bounded allocation are required");
  publicKey(seed.coordinatorPublicKey);
  if (seed.lease.format.configurationRevision < 1 || seed.lease.last >= 10 ** seed.lease.digits || pharmacyNumberPrefix(seed.lease.format, seed.lease.financialYear) !== seed.lease.prefix) fail("Prepared invoice prefix and sequence bounds require review");
  const operators = new Set(), counters = new Set(), actors = new Set(), drawers = new Set(), keys = new Set([hash(seed.coordinatorPublicKey)]);
  for (const operator of seed.operators) {
    if (!operator || !reference(operator.id) || !reference(operator.counterId) || !id(operator.actorId) || !id(operator.shiftId) || !text(operator.drawerCode) || !instant(operator.validFrom) || !instant(operator.validUntil) || operator.validFrom < seed.validFrom || operator.validUntil > seed.validUntil || operator.validUntil <= operator.validFrom || !/^[a-f0-9]{64}$/.test(operator.permitDigest) || operators.has(operator.id) || counters.has(operator.counterId) || actors.has(operator.actorId) || drawers.has(operator.shiftId)) fail("Each prepared cashier needs a distinct counter, identity, drawer and bounded permit");
    publicKey(operator.publicKey); if (keys.has(hash(operator.publicKey))) fail("Each cashier counter requires its own key, separate from the coordinator"); keys.add(hash(operator.publicKey)); operators.add(operator.id); counters.add(operator.counterId); actors.add(operator.actorId); drawers.add(operator.shiftId);
  }
  const products = new Map(seed.products.map(product => [product.id, product])), lots = new Map(seed.lots.map(lot => [lot.id, lot]));
  if (products.size !== seed.products.length || lots.size !== seed.lots.length) fail("Prepared product or lot identity is duplicated");
  for (const product of products.values()) {
    if (!id(product.id) || !whole(product.stockQuantity) || !whole(product.stockRevision) || BigInt(product.stockRevision) + BigInt(seed.lease.last - seed.lease.first + 1) >= BigInt(Number.MAX_SAFE_INTEGER) || !Array.isArray(product.lotIds) || !product.lotIds.length || product.lotIds.length > 5000 || new Set(product.lotIds).size !== product.lotIds.length) fail("Prepared product stock and lot references require review");
    let quantity = 0n;
    for (const lotId of product.lotIds) { const lot = lots.get(lotId) || fail("Prepared lot stock is missing"); if (lot.medicineId !== product.id || !whole(lot.quantity, 1) || lot.revision !== 0) fail("Prepared lot stock must belong to its original product"); quantity += BigInt(lot.quantity); }
    if (quantity > BigInt(product.stockQuantity)) fail("Prepared saleable stock exceeds physical stock");
  }
  if ([...lots.values()].some(lot => !id(lot.id) || !products.get(lot.medicineId)?.lotIds.includes(lot.id))) fail("An original prepared lot is unlinked");
  if (Buffer.byteLength(canonical(seed)) > 64 * 1024 * 1024) fail("Prepared journal exceeds its supported bound");
}

/** A kernel-released SQLite lock prevents a second local process from becoming
 * the writer. There is no heartbeat/TTL takeover. Financial state is separately
 * committed with synchronous=FULL; every value is encrypted and row-bound.
 */
export class PharmacyLanJournal {
  private db!: DatabaseSync;
  private writer: DatabaseSync;
  private encryptionKey: Buffer;
  private signingKey: KeyObject;
  private authorityId: string;
  private closed = false;
  private bootWall: number;
  private bootMonotonic = performance.now();
  private clock: () => number;

  constructor(options: { path: string; authorityId: string; encryptionKey: Uint8Array; signingKey: KeyObject; seed?: LanJournalSeed; clock?: () => number }) {
    if (!reference(options.authorityId) || options.encryptionKey.byteLength !== 32 || options.signingKey.type !== "private" || options.signingKey.asymmetricKeyType !== "ec") fail("Original journal key, signing identity and authority are required");
    this.encryptionKey = Buffer.from(options.encryptionKey); this.signingKey = options.signingKey; this.authorityId = options.authorityId; this.clock = options.clock || Date.now; this.bootWall = this.clock();
    const file = resolve(options.path); this.writer = new DatabaseSync(`${file}.writer`, { enableDoubleQuotedStringLiterals: false, allowExtension: false });
    try {
      this.writer.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
      const originPath = `${file}.origin`, fresh = !existsSync(originPath);
      if (fresh && (existsSync(file) || !options.seed) || !fresh && !existsSync(file)) fail("Original journal files are missing or incomplete; do not provision replacement stock");
      if (fresh) {
        seedValue(options.seed!);
        const marker = { version: 1, authorityId: options.authorityId, path: file, fileId: crypto.randomUUID() }, descriptor = openSync(originPath, "wx", 0o600);
        try { writeFileSync(descriptor, JSON.stringify({ marker, mac: crypto.createHmac("sha256", this.encryptionKey).update(canonical(marker)).digest("hex") })); fsyncSync(descriptor); } finally { closeSync(descriptor); }
      }
      const origin = JSON.parse(readFileSync(originPath, "utf8"));
      if (origin.marker?.version !== 1 || origin.marker.authorityId !== options.authorityId || origin.marker.path !== file || origin.mac !== crypto.createHmac("sha256", this.encryptionKey).update(canonical(origin.marker)).digest("hex")) fail("Original journal origin, path or encryption key changed; recovery exports cannot become live writers");
      const originDigest = hash(origin);
      this.db = new DatabaseSync(file, { enableDoubleQuotedStringLiterals: false, allowExtension: false });
      this.db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0; PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS entries (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT");
      const integrity = this.db.prepare("PRAGMA quick_check").get(); if (!integrity || Object.values(integrity)[0] !== "ok") fail("The original local journal needs integrity review");
      this.transaction(() => {
        const existing = this.read<Head>("head");
        if (existing) { if (existing.originDigest !== originDigest || options.seed && existing.seedDigest !== hash(options.seed)) fail("This original journal was provisioned with different evidence"); }
        else {
          if (!fresh || !options.seed || options.seed.authorityId !== options.authorityId || this.db.prepare("SELECT id FROM entries LIMIT 1").get()) fail("A missing original head cannot be replaced by a new preparation");
          const originalSeed = options.seed || fail("Verified original preparation is required"); seedValue(originalSeed);
          const { products, lots, ...seed } = originalSeed;
          this.insert("head", { ...seed, version: 1, originDigest, seedDigest: hash(originalSeed), nextSequence: seed.lease.first, lastDigest: null, lastIssuedAt: null, acknowledgedSequence: seed.lease.first - 1, revoked: [], stop: null } satisfies Head);
          for (const product of products) this.insert(`product:${product.id}`, product);
          for (const lot of lots) this.insert(`lot:${lot.id}`, lot);
        }
        const head = this.head(), actualKey = crypto.createPublicKey(this.signingKey).export({ format: "jwk" });
        if (head.authorityId !== options.authorityId || canonical(actualKey) !== canonical(head.coordinatorPublicKey)) fail("The original coordinator signing key does not match its prepared journal");
      });
    } catch (failure) { try { this.db!.close(); } catch { /* Connection may not have opened. */ } this.writer.close(); this.encryptionKey.fill(0); throw failure; }
  }
  private transaction<T>(work: () => T): T {
    if (this.closed) return fail("The original journal is closed"); this.db.exec("BEGIN IMMEDIATE");
    try { const result = work(); this.db.exec("COMMIT"); return result; } catch (failure) { try { this.db.exec("ROLLBACK"); } catch { /* Preserve original failure. */ } throw failure; }
  }
  private seal(id: string, value: unknown): string {
    const nonce = crypto.randomBytes(12), cipher = crypto.createCipheriv("aes-256-gcm", this.encryptionKey, nonce); cipher.setAAD(Buffer.from(`${this.authorityId}\n${id}`));
    const bytes = Buffer.concat([cipher.update(canonical(value), "utf8"), cipher.final()]); return JSON.stringify({ version: 1, nonce: nonce.toString("base64"), ciphertext: bytes.toString("base64"), tag: cipher.getAuthTag().toString("base64") } satisfies Sealed);
  }
  private open<T>(id: string, value: string): T {
    try { const sealed = JSON.parse(value) as Sealed; if (sealed.version !== 1) return fail("Unsupported sealed record"); const decipher = crypto.createDecipheriv("aes-256-gcm", this.encryptionKey, Buffer.from(sealed.nonce, "base64")); decipher.setAAD(Buffer.from(`${this.authorityId}\n${id}`)); decipher.setAuthTag(Buffer.from(sealed.tag, "base64")); return JSON.parse(Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64")), decipher.final()]).toString("utf8")) as T; }
    catch { return fail("Original encrypted journal evidence is unavailable or changed; preserve this PC for recovery"); }
  }
  private read<T>(id: string): T | null { const row = this.db.prepare("SELECT value FROM entries WHERE id=?").get(id); return row ? this.open<T>(id, String(row.value)) : null; }
  private insert(id: string, value: unknown) { this.db.prepare("INSERT INTO entries(id,value) VALUES(?,?)").run(id, this.seal(id, value)); }
  private replace(id: string, value: unknown) { if (this.db.prepare("UPDATE entries SET value=? WHERE id=?").run(this.seal(id, value), id).changes !== 1) fail("Original local checkpoint is missing"); }
  private head() { return this.read<Head>("head") || fail("Original journal head is unavailable"); }
  private authenticate(head: Head, intent: LanSaleIntent, proof: string) {
    intentValue(intent); const operator = head.operators.find(row => row.id === intent.operatorId && row.counterId === intent.counterId);
    if (!operator || typeof proof !== "string" || !/^[\w-]{86}$/.test(proof) || !crypto.verify("sha256", Buffer.from(lanIntentMessage(head.authorityId, intent)), { key: publicKey(operator.publicKey), dsaEncoding: "ieee-p1363" }, Buffer.from(proof, "base64url"))) return fail("The original paired cashier/counter must authenticate this intent");
    return operator;
  }
  private time(head: Head) {
    const now = this.clock(), monotonic = performance.now() - this.bootMonotonic;
    if (!Number.isFinite(now) || Math.abs(now - this.bootWall - monotonic) > 60000 || now < Date.parse(head.lastIssuedAt || head.validFrom) || now < Date.parse(head.validFrom) || now > Date.parse(head.validUntil)) return fail("Coordinator clock or authorization window requires review before new issuance");
    return new Date(now).toISOString();
  }
  private build(head: Head, operator: LanOperator, intent: LanSaleIntent, issuedAt: string) {
    if (head.stop || head.revoked.includes(operator.id) || issuedAt < operator.validFrom || issuedAt > operator.validUntil || head.nextSequence > head.lease.last || head.calculationEngineSha256 !== PHARMACY_CALCULATION_ENGINE_SHA256 || head.documentEngineSha256 !== PHARMACY_OFFLINE_DOCUMENT_SHA256) fail("New local issuance is stopped, revoked, exhausted or outside its original authorization");
    const stock: LanReceipt["stock"] = [], balances: LanReceipt["products"] = [], lines: LanReceipt["lines"] = [];
    const source = intent.lines.map(line => {
      const product = this.read<LanProduct>(`product:${line.medicineId}`); if (!product || product.unitDefinition.version !== line.expectedUnitVersion || product.stockQuantity < line.quantity) return fail("Original product units or physical stock changed; review this bill");
      const today = new Date(Date.parse(issuedAt) + 330 * 60000).toISOString().slice(0, 10);
      const lots = product.lotIds.map(lotId => this.read<LanLot>(`lot:${lotId}`) || fail("An original lot checkpoint is missing")).filter(lot => lot.quantity > 0 && (lot.expiryPrecision === "month" ? lot.expiryValue >= today.slice(0, 7) : lot.expiryValue >= today));
      lots.sort((a, b) => { const expiry = (lot: LanLot) => lot.expiryPrecision === "month" ? `${lot.expiryValue}-32` : lot.expiryValue; return expiry(a).localeCompare(expiry(b)) || a.id.localeCompare(b.id); });
      let remaining = line.quantity; const allocations: (LanLot & { quantity: number })[] = [], proof: LanReceipt["lines"][number]["allocations"] = [];
      for (const lot of lots) { if (!remaining) break; const quantity = Math.min(remaining, lot.quantity); stock.push({ lotId: lot.id, before: lot.quantity, after: lot.quantity - quantity, revision: lot.revision + 1 }); proof.push({ lotId: lot.id, quantity, expectedRevision: lot.revision }); allocations.push({ ...lot, quantity }); remaining -= quantity; if (stock.length > 1000 || allocations.length > 100) fail("Bill exceeds the supported lot allocation bound"); }
      if (remaining) fail("Another counter used the available stock, or remaining lots expired; review this bill");
      balances.push({ medicineId: product.id, before: product.stockQuantity, after: product.stockQuantity - line.quantity, revision: product.stockRevision + 1 });
      lines.push({ lineId: line.lineId, medicineId: product.id, discountPaise: line.discountPaise, allocations: proof });
      return { lineId: line.lineId, product, allocations, discountPaise: line.discountPaise };
    });
    const document = buildOfflinePharmacyDocument({ actorId: operator.actorId, issuedAt, financialYear: head.lease.financialYear, issuer: head.issuer, issuerRevision: head.issuerRevision, issuerReviewReference: head.issuerReviewReference, lines: source, invoiceDiscountPaise: intent.invoiceDiscountPaise, roundOffPaise: intent.roundOffPaise });
    const invoice = { ...document, invoiceNumber: `${head.lease.prefix}${String(head.nextSequence).padStart(head.lease.digits, "0")}`, numberingVersion: 3 as const, invoiceSeries: head.lease.prefix, numberingSnapshot: { ...head.lease.format, prefix: head.lease.prefix, sequence: head.nextSequence } };
    if (!validPharmacyInvoiceNumber({ ...invoice, issuedAt: new Date(issuedAt) })) fail("Prepared invoice number does not match its original financial-year allocation");
    return { invoice, stock, products: balances, lines };
  }
  /** The future authenticated transport may quote without mutating stock. */
  quote(intent: LanSaleIntent, operatorProof: string) { return this.transaction(() => { const head = this.head(), operator = this.authenticate(head, intent, operatorProof), invoice = this.build(head, operator, intent, this.time(head)).invoice; return { issued: false as const, totalPaise: invoice.calculation.totals.payablePaise, calculation: invoice.calculation }; }); }
  issue(intent: LanSaleIntent, operatorProof: string): StoredLanReceipt {
    return this.transaction(() => {
      const head = this.head(), operator = this.authenticate(head, intent, operatorProof), requestDigest = hash(intent), commandKey = `command:${hash(intent.commandId)}`, existing = this.read<StoredLanReceipt>(commandKey);
      if (existing) { if (existing.receipt.requestDigest !== requestDigest) fail("This original command already contains a different intent; recover its existing bill"); return existing; }
      const issuedAt = this.time(head), document = this.build(head, operator, intent, issuedAt), total = document.invoice.calculation.totals.payablePaise;
      if (total !== intent.expectedTotalPaise || intent.cashTenderedPaise < total) fail("Review the current amount and actual confirmed cash before saving");
      const receipt: LanReceipt = { version: 1, purpose: "ekavyu.pharmacy.lan-receipt.v1", authorityId: head.authorityId, manifestDigest: head.manifestDigest, sequence: head.nextSequence, previousDigest: head.lastDigest,
        calculationEngineSha256: head.calculationEngineSha256, documentEngineSha256: head.documentEngineSha256, enrollmentId: head.enrollmentId,
        scope: { organizationId: head.organizationId, locationId: head.locationId, deviceId: head.deviceId }, operator, intent: structuredClone(intent), operatorProof, requestDigest, ...document,
        payment: { shiftId: operator.shiftId, drawerCode: operator.drawerCode, collectedPaise: total, cashTenderedPaise: intent.cashTenderedPaise, changePaise: intent.cashTenderedPaise - total, manualConfirmed: true, evidenceMode: "staff_confirmed_manual" } };
      const digest = hash(receipt), stored = { receipt, digest, coordinatorProof: signature(this.signingKey, lanReceiptMessage(head.authorityId, digest)) };
      for (const state of receipt.stock) { const lot = this.read<LanLot>(`lot:${state.lotId}`)!; this.replace(`lot:${lot.id}`, { ...lot, quantity: state.after, revision: state.revision }); }
      for (const state of receipt.products) { const product = this.read<LanProduct>(`product:${state.medicineId}`)!; this.replace(`product:${product.id}`, { ...product, stockQuantity: state.after, stockRevision: state.revision }); }
      this.insert(commandKey, stored); this.insert(`sequence:${String(head.nextSequence).padStart(12, "0")}`, { commandKey, digest });
      this.replace("head", { ...head, nextSequence: head.nextSequence + 1, lastDigest: digest, lastIssuedAt: issuedAt }); return stored;
    });
  }
  /** Existing receipts remain recoverable after expiry, revocation or stop. */
  recover(intent: LanSaleIntent, proof: string) { return this.transaction(() => { const head = this.head(); this.authenticate(head, intent, proof); const saved = this.read<StoredLanReceipt>(`command:${hash(intent.commandId)}`); if (saved && saved.receipt.requestDigest !== hash(intent)) fail("Original command payload differs"); return saved; }); }
  checkpoint() { return this.transaction(() => { const head = this.head(); return { authorityId: head.authorityId, nextSequence: head.nextSequence, acknowledgedSequence: head.acknowledgedSequence, lastDigest: head.lastDigest, stop: head.stop }; }); }
  receipts(afterSequence: number, limit = 50) {
    if (!whole(afterSequence) || !whole(limit, 1) || limit > 100) fail("Choose a bounded original receipt page");
    return this.transaction(() => { const head = this.head(); if (afterSequence < head.lease.first - 1 || afterSequence >= head.nextSequence) fail("Receipt page lies outside the original sequence"); const result: StoredLanReceipt[] = []; for (let sequence = afterSequence + 1; sequence < head.nextSequence && result.length < limit; sequence++) { const key = this.read<{ commandKey: string; digest: string }>(`sequence:${String(sequence).padStart(12, "0")}`) || fail("An original sequence is missing"); const row = this.read<StoredLanReceipt>(key.commandKey) || fail("Original receipt is missing"); if (row.digest !== key.digest || hash(row.receipt) !== row.digest) fail("Original receipt digest changed"); result.push(row); } return result; });
  }
  /** Internal manager operations: never expose without authenticated authority. */
  revokeOperator(operatorId: string, reviewReference: string) {
    if (!reference(operatorId) || !text(reviewReference)) fail("Record the original operator and actual revocation review");
    return this.transaction(() => { const head = this.head(); if (head.stop || !head.operators.some(row => row.id === operatorId)) fail("Original active operator is unavailable"); if (head.revoked.includes(operatorId)) return; const event = { operatorId, reviewReference, at: this.time(head), authorityId: head.authorityId }; this.insert(`revoked:${operatorId}`, { ...event, proof: signature(this.signingKey, `ekavyu.pharmacy.lan-revocation.v1\n${canonical(event)}`) }); this.replace("head", { ...head, revoked: [...head.revoked, operatorId] }); });
  }
  stop(commandId: string, reviewReference: string): LanStop {
    if (!reference(commandId) || !text(reviewReference)) fail("Retain the original stop reference and actual review");
    return this.transaction(() => { const head = this.head(); if (head.stop) { if (head.stop.commandId !== commandId || head.stop.reviewReference !== reviewReference) fail("Recover the original stopped checkpoint"); return head.stop; }
      const now = this.clock(), stoppedAt = new Date(now).toISOString(); if (now < Date.parse(head.lastIssuedAt || head.validFrom) || Math.abs(now - this.bootWall - (performance.now() - this.bootMonotonic)) > 60000) fail("Coordinator clock requires review before stopping");
      const checkpoint = { authorityId: head.authorityId, sequence: head.nextSequence - 1, lastDigest: head.lastDigest, stoppedAt, commandId, reviewReference }, stop = { ...checkpoint, proof: signature(this.signingKey, `ekavyu.pharmacy.lan-stop.v1\n${canonical(checkpoint)}`) }; this.replace("head", { ...head, stop }); return stop;
    });
  }
  exportReadOnlyBackup(): string {
    return this.transaction(() => { const head = this.head(), records = this.db.prepare("SELECT id,value FROM entries ORDER BY id").all(); if (records.length > 65000) fail("Read-only recovery export exceeds its record bound"); const payload = canonical({ version: 1, purpose: "ekavyu.pharmacy.lan-read-only-recovery.v1", authorityId: head.authorityId, sequence: head.nextSequence - 1, records }); if (Buffer.byteLength(payload) > 128 * 1024 * 1024) fail("Read-only recovery export exceeds its byte bound"); return JSON.stringify({ payload, sha256: crypto.createHash("sha256").update(payload).digest("hex"), proof: signature(this.signingKey, `ekavyu.pharmacy.lan-read-only-recovery.v1\n${payload}`) }); });
  }
  close() { if (this.closed) return; this.closed = true; try { this.db.close(); } finally { this.writer.close(); this.encryptionKey.fill(0); } }
}
