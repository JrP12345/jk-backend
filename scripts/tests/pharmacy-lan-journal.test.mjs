import assert from 'node:assert/strict';
import { test } from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { PharmacyLanJournal, lanIntentMessage, lanReceiptMessage } from '../../coordinator/PharmacyLanJournal.ts';
import { PHARMACY_CALCULATION_ENGINE_SHA256 } from '../../utilities/pharmacyCalculationVersion.ts';
import { PHARMACY_OFFLINE_DOCUMENT_SHA256 } from '../../utilities/pharmacyOfflineDocumentVersion.ts';
const id = digit => digit.repeat(24), now = Date.parse('2026-11-24T12:00:00.000Z');
function fixture(quantity = 10) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ekavyu-lan-journal-test-'));
  const signingKey = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const keys = [0, 1].map(() => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey);
  const operators = keys.map((key, index) => ({ id: `operator-${index}`, counterId: `counter-${index}`, actorId: id(String(index + 4)), shiftId: id(String(index + 6)), drawerCode: `SYNTHETIC-${index}`, validFrom: '2026-11-24T11:00:00.000Z', validUntil: '2026-11-24T20:00:00.000Z', permitDigest: String(index + 1).repeat(64), publicKey: crypto.createPublicKey(key).export({ format: 'jwk' }) }));
  const seed = { authorityId: crypto.randomUUID(), organizationId: id('1'), locationId: id('2'), deviceId: crypto.randomUUID(), enrollmentId: crypto.randomUUID(), manifestDigest: 'a'.repeat(64), coordinatorPublicKey: crypto.createPublicKey(signingKey).export({ format: 'jwk' }), calculationEngineSha256: PHARMACY_CALCULATION_ENGINE_SHA256, documentEngineSha256: PHARMACY_OFFLINE_DOCUMENT_SHA256,
    validFrom: '2026-11-24T11:00:00.000Z', validUntil: '2026-11-24T20:00:00.000Z', lease: { prefix: 'LAN-26-27/', financialYear: '2026-27', first: 1, last: 20, digits: 6, format: { version: 1, prefixTemplate: 'LAN-{FY}/', digits: 6, resetPolicy: 'financial_year', configurationRevision: 1 } },
    issuer: { legalName: 'Synthetic pharmacy', address: 'Synthetic address', stateCode: '27', registration: 'unregistered', drugLicenceNumbers: ['SYNTHETIC-ONLY'], authorisedSignatory: 'Synthetic operator' }, issuerRevision: 1, issuerReviewReference: 'Synthetic issuer review', operators,
    products: [{ id: id('3'), name: 'Synthetic ordinary medicine', unitDefinition: { version: 1, baseUnit: 'tablet', packUnit: 'strip', unitsPerPack: 10 }, hsnSacCode: '3004', unitCode: 'NOS', gstRateBps: 0, taxTreatment: 'exempt', stockQuantity: quantity, stockRevision: 1, lotIds: [id('8')] }],
    lots: [{ id: id('8'), medicineId: id('3'), quantity, revision: 0, batchNumber: 'SYNTHETIC-BATCH', expiryValue: '2099-12', expiryPrecision: 'month', sellingPricePaise: 1000, mrpPaise: 1200 }] };
  const options = { path: path.join(directory, 'original.sqlite'), authorityId: seed.authorityId, encryptionKey: crypto.randomBytes(32), signingKey, clock: () => now };
  let journal;
  const open = (provision = false) => (journal = new PharmacyLanJournal({ ...options, ...(provision ? { seed } : {}) }));
  const intent = (operator = 0, units = 1, changes = {}) => ({ commandId: crypto.randomUUID(), operatorId: operators[operator].id, counterId: operators[operator].counterId, expectedTotalPaise: units * 1000, cashTenderedPaise: units * 1000 + 100, invoiceDiscountPaise: 0, roundOffPaise: 0, manualConfirmed: true, lines: [{ lineId: crypto.randomUUID(), medicineId: id('3'), quantity: units, expectedUnitVersion: 1, discountPaise: 0 }], ...changes });
  const proof = (intent, operator = 0) => crypto.sign('sha256', Buffer.from(lanIntentMessage(seed.authorityId, intent)), { key: keys[operator], dsaEncoding: 'ieee-p1363' }).toString('base64url');
  return { directory, seed, options, keys, open, intent, proof, close: () => journal?.close() };
}
function withFixture(work, quantity) { const f = fixture(quantity); try { return work(f); } finally { f.close(); const target = fs.realpathSync(f.directory); assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir())); assert(path.basename(target).startsWith('ekavyu-lan-journal-test-')); fs.rmSync(target, { recursive: true, force: true }); } }

test('two cashiers share stock and numbering with distinct actor/drawer evidence; same-key retry is exact', () => withFixture(f => {
  const journal = f.open(true), first = f.intent(0, 3), saved = journal.issue(first, f.proof(first));
  assert.equal(saved.receipt.invoice.invoiceNumber, 'LAN-26-27/000001'); assert.equal(saved.receipt.invoice.createdBy, id('4')); assert.equal(saved.receipt.payment.shiftId, id('6')); assert.equal(saved.receipt.payment.changePaise, 100);
  assert.deepEqual(saved.receipt.stock, [{ lotId: id('8'), before: 10, after: 7, revision: 1 }]); const quoteIntent = f.intent(1, 2), quote = journal.quote(quoteIntent, f.proof(quoteIntent, 1)); assert.equal(quote.issued, false); assert.equal(quote.totalPaise, 2000); assert.equal(Object.hasOwn(quote, 'invoiceNumber'), false); assert.equal(journal.checkpoint().nextSequence, 2);
}));

test('same command recovery survives restart and does not duplicate stock, invoice or payment', () => withFixture(f => {
  let journal = f.open(true); const intent = f.intent(0, 3), saved = journal.issue(intent, f.proof(intent));
  assert.deepEqual(journal.issue(intent, f.proof(intent)), saved); journal.close(); journal = f.open(); assert.deepEqual(journal.recover(intent, f.proof(intent)), saved); assert.deepEqual(journal.issue(intent, f.proof(intent)), saved);
  const second = f.intent(1, 2), next = journal.issue(second, f.proof(second, 1)); assert.equal(next.receipt.sequence, 2); assert.equal(next.receipt.previousDigest, saved.digest); assert.equal(next.receipt.invoice.createdBy, id('5')); assert.equal(next.receipt.payment.shiftId, id('7')); assert.equal(next.receipt.stock[0].after, 5);
  assert.equal(crypto.verify('sha256', Buffer.from(lanReceiptMessage(f.seed.authorityId, next.digest)), { key: crypto.createPublicKey(f.options.signingKey), dsaEncoding: 'ieee-p1363' }, Buffer.from(next.coordinatorProof, 'base64url')), true);
  const changed = { ...intent, cashTenderedPaise: intent.cashTenderedPaise + 100 }; assert.throws(() => journal.issue(changed, f.proof(changed)), /different intent/); assert.equal(journal.receipts(0).length, 2);
}));

test('last-unit competition and invalid cash or signatures leave one conserved sequence', () => withFixture(f => {
  const journal = f.open(true), first = f.intent(0, 1), second = f.intent(1, 1);
  const invalid = { ...first, manualConfirmed: false }; assert.throws(() => journal.issue(invalid, f.proof(invalid)), /cash-sale intent/);
  assert.throws(() => journal.issue(first, f.proof(first, 1)), /authenticate/);
  const mismatch = { ...first, expectedTotalPaise: 900 }; assert.throws(() => journal.issue(mismatch, f.proof(mismatch)), /current amount/);
  const short = { ...first, cashTenderedPaise: 999 }; assert.throws(() => journal.issue(short, f.proof(short)), /actual confirmed cash/);
  assert.equal(journal.checkpoint().nextSequence, 1); journal.issue(first, f.proof(first)); assert.throws(() => journal.issue(second, f.proof(second, 1)), /stock changed|available stock/); assert.equal(journal.checkpoint().nextSequence, 2);
}, 1));

test('a failed head write rolls back stock, receipt, number and original command atomically', () => withFixture(f => {
  const journal = f.open(true), admin = new DatabaseSync(f.options.path), intent = f.intent(0, 2);
  try { admin.exec("CREATE TRIGGER synthetic_failure BEFORE UPDATE ON entries WHEN NEW.id='head' BEGIN SELECT RAISE(ABORT,'synthetic disk failure'); END"); assert.throws(() => journal.issue(intent, f.proof(intent)), /synthetic disk failure/); assert.equal(journal.recover(intent, f.proof(intent)), null); assert.equal(journal.checkpoint().nextSequence, 1); admin.exec('DROP TRIGGER synthetic_failure'); const saved = journal.issue(intent, f.proof(intent)); assert.equal(saved.receipt.stock[0].before, 10); assert.equal(saved.receipt.stock[0].after, 8); assert.equal(saved.receipt.sequence, 1); }
  finally { admin.close(); }
}));

test('exclusive writer lock prevents another process taking ownership while the first remains open', () => withFixture(f => {
  f.open(true);
  const source = `import fs from'node:fs';import crypto from'node:crypto';import{PharmacyLanJournal}from'./coordinator/PharmacyLanJournal.ts';const v=JSON.parse(fs.readFileSync(0,'utf8'));try{new PharmacyLanJournal({...v,encryptionKey:Buffer.from(v.encryptionKey,'base64'),signingKey:crypto.createPrivateKey(v.signingKey)});process.exitCode=12}catch(e){if(!e.message.includes('locked'))throw e}`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd: path.resolve(import.meta.dirname, '../..'), input: JSON.stringify({ ...f.options, clock: undefined, encryptionKey: f.options.encryptionKey.toString('base64'), signingKey: f.options.signingKey.export({ format: 'pem', type: 'pkcs8' }) }), encoding: 'utf8' }); assert.equal(child.status, 0, child.stderr);
  assert.throws(() => new PharmacyLanJournal(f.options), /locked/);
}));

test('OS process exit after commit releases the lock and the original bill recovers before any replacement', () => withFixture(f => {
  const intent = f.intent(), proof = f.proof(intent);
  const source = `import fs from'node:fs';import crypto from'node:crypto';import{PharmacyLanJournal}from'./coordinator/PharmacyLanJournal.ts';const v=JSON.parse(fs.readFileSync(0,'utf8'));const j=new PharmacyLanJournal({...v.options,seed:v.seed,encryptionKey:Buffer.from(v.options.encryptionKey,'base64'),signingKey:crypto.createPrivateKey(v.options.signingKey),clock:()=>${now}});j.issue(v.intent,v.proof);process.exit(37)`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source], { cwd: path.resolve(import.meta.dirname, '../..'), input: JSON.stringify({ seed: f.seed, intent, proof, options: { ...f.options, clock: undefined, encryptionKey: f.options.encryptionKey.toString('base64'), signingKey: f.options.signingKey.export({ format: 'pem', type: 'pkcs8' }) } }), encoding: 'utf8' }); assert.equal(child.status, 37, child.stderr);
  const journal = f.open(), saved = journal.recover(intent, proof); assert.equal(saved.receipt.sequence, 1); assert.equal(journal.issue(intent, proof).digest, saved.digest); assert.equal(journal.checkpoint().nextSequence, 2);
}));

test('cashier revocation and a durable stop block new issuance but preserve original recovery', () => withFixture(f => {
  let journal = f.open(true); const intent = f.intent(), saved = journal.issue(intent, f.proof(intent)); journal.revokeOperator('operator-0', 'Synthetic cashier removed'); const another = f.intent(); assert.throws(() => journal.issue(another, f.proof(another)), /revoked/); assert.equal(journal.issue(intent, f.proof(intent)).digest, saved.digest);
  const stopped = journal.stop('stop-command-1', 'Synthetic complete stop review'); journal.close(); journal = f.open(); assert.deepEqual(journal.stop('stop-command-1', 'Synthetic complete stop review'), stopped); assert.throws(() => journal.stop('stop-command-2', 'Another review'), /original stopped checkpoint/); const second = f.intent(1); assert.throws(() => journal.issue(second, f.proof(second, 1)), /stopped/); assert.equal(journal.recover(intent, f.proof(intent)).digest, saved.digest);
}));

test('expired and backwards clocks stop new bills without hiding old issued evidence', () => withFixture(f => {
  let journal = f.open(true); const intent = f.intent(), saved = journal.issue(intent, f.proof(intent)); journal.close();
  journal = new PharmacyLanJournal({ ...f.options, clock: () => now - 1000 }); try { const next = f.intent(); assert.throws(() => journal.issue(next, f.proof(next)), /clock/); assert.equal(journal.recover(intent, f.proof(intent)).digest, saved.digest); } finally { journal.close(); }
  journal = new PharmacyLanJournal({ ...f.options, clock: () => Date.parse(f.seed.validUntil) + 1 }); try { const next = f.intent(); assert.throws(() => journal.issue(next, f.proof(next)), /authorization window/); assert.equal(journal.recover(intent, f.proof(intent)).digest, saved.digest); } finally { journal.close(); }
}));

test('storage and read-only backups contain encrypted rows; altered/missing/copy evidence cannot reset the ledger', () => withFixture(f => {
  let journal = f.open(true); const intent = f.intent(); journal.issue(intent, f.proof(intent)); const backup = JSON.parse(journal.exportReadOnlyBackup()); assert.equal(backup.payload.includes('Synthetic ordinary medicine'), false); assert.equal(backup.payload.includes('SYNTHETIC-BATCH'), false); assert.equal(backup.payload.includes('PRIVATE KEY'), false); assert.equal(crypto.verify('sha256', Buffer.from(`ekavyu.pharmacy.lan-read-only-recovery.v1\n${backup.payload}`), { key: crypto.createPublicKey(f.options.signingKey), dsaEncoding: 'ieee-p1363' }, Buffer.from(backup.proof, 'base64url')), true);
  journal.close(); assert.equal(fs.readFileSync(f.options.path).includes(Buffer.from('Synthetic ordinary medicine')), false);
  assert.throws(() => new PharmacyLanJournal({ ...f.options, encryptionKey: crypto.randomBytes(32) }), /encryption key changed/);
  const copied = path.join(f.directory, 'copy.sqlite'); fs.copyFileSync(f.options.path, copied); fs.copyFileSync(`${f.options.path}.origin`, `${copied}.origin`); assert.throws(() => new PharmacyLanJournal({ ...f.options, path: copied }), /origin, path/);
  const admin = new DatabaseSync(f.options.path); try { admin.prepare("UPDATE entries SET value=? WHERE id='head'").run('{}'); } finally { admin.close(); } assert.throws(() => f.open(true), /encrypted journal evidence/);
}));

test('a missing original database or head cannot be reprovisioned from the prepared stock', () => withFixture(f => {
  const journal = f.open(true); journal.close(); const admin = new DatabaseSync(f.options.path); try { admin.exec("DELETE FROM entries WHERE id='head'"); } finally { admin.close(); } assert.throws(() => f.open(true), /missing original head/); fs.unlinkSync(f.options.path); assert.throws(() => f.open(true), /missing or incomplete/);
}));

test('FEFO excludes an expired lot and conserves physical versus prepared saleable stock', () => withFixture(f => {
  f.seed.products[0].lotIds = [id('8'), id('9'), id('a')]; f.seed.products[0].stockQuantity = 10;
  f.seed.lots[0].quantity = 3; f.seed.lots[0].expiryValue = '2026-12';
  f.seed.lots.push({ ...f.seed.lots[0], id: id('9'), quantity: 4, expiryValue: '2027-01' }, { ...f.seed.lots[0], id: id('a'), quantity: 3, expiryValue: '2026-10' });
  const journal = f.open(true), intent = f.intent(0, 5), saved = journal.issue(intent, f.proof(intent));
  assert.deepEqual(saved.receipt.stock.map(row => [row.lotId, row.before, row.after]), [[id('8'), 3, 0], [id('9'), 4, 2]]); assert.equal(saved.receipt.products[0].after, 5);
  const next = f.intent(1, 3); assert.throws(() => journal.issue(next, f.proof(next, 1)), /remaining lots expired/); assert.equal(journal.checkpoint().nextSequence, 2);
}));

test('preparation refuses shared identities, drawers, keys, numbering and stock that can overflow', () => {
  for (const mutate of [seed => { seed.operators[1].actorId = seed.operators[0].actorId; }, seed => { seed.operators[1].shiftId = seed.operators[0].shiftId; }, seed => { seed.operators[1].publicKey = seed.operators[0].publicKey; }, seed => { seed.operators[0].publicKey = seed.coordinatorPublicKey; }, seed => { seed.lease.last = 10000; }, seed => { seed.lease.prefix = 'CHANGED/'; }, seed => { seed.products[0].stockRevision = Number.MAX_SAFE_INTEGER - 1; }, seed => { seed.products[0].stockQuantity = 1; }]) {
    withFixture(f => { mutate(f.seed); assert.throws(() => f.open(true)); });
  }
});

test('number exhaustion and stale units fail before changing the last committed checkpoint', () => withFixture(f => {
  f.seed.lease.last = 1; const journal = f.open(true), wrong = f.intent(0); wrong.lines[0].expectedUnitVersion = 2; assert.throws(() => journal.issue(wrong, f.proof(wrong)), /units or physical stock changed/);
  const first = f.intent(); journal.issue(first, f.proof(first)); const second = f.intent(1); assert.throws(() => journal.issue(second, f.proof(second, 1)), /exhausted/); assert.equal(journal.receipts(0).length, 1); assert.throws(() => journal.receipts(0, 101), /bounded/);
}));
