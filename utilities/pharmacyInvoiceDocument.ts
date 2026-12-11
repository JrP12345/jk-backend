import { CommandError } from "../services/CommandReceiptService.ts";

/** Join the invoice to its captured supply evidence, never to today's product catalogue. */
export function counterInvoiceDocument(invoice: any, source: { lines: any[] }) {
  if (source.lines.length !== invoice.items.length) throw new CommandError(409, "Counter invoice source evidence needs review");
  const byId = new Map(source.lines.map(line => [String(line._id), line]));
  const items = invoice.items.map((item: any) => {
    const line = byId.get(String(item.pharmacyDispenseLineId));
    if (!line) throw new CommandError(409, "Counter invoice source line needs review");
    return {
      ...item,
      unitSnapshot: line.unitSnapshot,
      ...(line.manufacturer ? { manufacturer: line.manufacturer } : {}),
      ...(line.wholesalePriceBasis ? { wholesalePriceBasis: line.wholesalePriceBasis } : {}),
      ...(line.tradeDiscountBps !== undefined ? { tradeDiscountBps: line.tradeDiscountBps } : {}),
      ...(line.packs !== undefined ? { packs: line.packs } : {}),
      ...(line.looseUnits !== undefined ? { looseUnits: line.looseUnits } : {}),
      ...(line.billedQuantity !== undefined ? { billedQuantity: line.billedQuantity } : {}),
      ...(line.freePacks !== undefined ? { freePacks: line.freePacks } : {}),
      ...(line.freeLooseUnits !== undefined ? { freeLooseUnits: line.freeLooseUnits } : {}),
      ...(line.freeQuantity !== undefined ? { freeQuantity: line.freeQuantity } : {}),
      ...(line.billedRateNumeratorPaise !== undefined ? { billedRateNumeratorPaise: line.billedRateNumeratorPaise } : {}),
      ...(line.billedRateDenominatorUnits !== undefined ? { billedRateDenominatorUnits: line.billedRateDenominatorUnits } : {}),
      ...(line.scheme || item.scheme ? { scheme: line.scheme || item.scheme } : {}),
      ...(line.pricingAllocations[0]?.nonLot ? { nonLotUnitPricePaise: Math.round(line.pricingAllocations[0].unitPrice * 100) } : {}),
      batches: line.pricingAllocations.filter((lot: any) => !lot.nonLot).map((lot: any) => ({
        batchId: lot.batchId,
        batchNumber: lot.batchNumber,
        expiryValue: lot.expiryValue,
        expiryPrecision: lot.expiryPrecision,
        ...(lot.billedQuantity !== undefined ? { billedQuantity: lot.billedQuantity } : {}),
        ...(lot.freeQuantity !== undefined ? { freeQuantity: lot.freeQuantity } : {}),
        quantity: lot.quantity,
        sellingPricePaise: Number.isSafeInteger(lot.unitRatePaise) ? lot.unitRatePaise : Math.round(lot.unitPrice * 100),
        mrpPaise: lot.mrpPaise,
      })),
    };
  });
  const { _id, __v: _version, ...fields } = invoice;
  return { ...fields, id: String(_id), items };
}
