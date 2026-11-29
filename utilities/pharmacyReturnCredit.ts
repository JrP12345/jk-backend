import { CommandError } from "../services/CommandReceiptService.ts";

function whole(value: number, label: string, minimum = 0): bigint {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new CommandError(409, `Invalid ${label}: expected a bounded integer`);
  }
  return BigInt(value);
}

function bounded(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new CommandError(409, "Wholesale return credit exceeds supported monetary bound");
  }
  return Number(value);
}

export interface WholesaleReturnSourceLine {
  lineId: string;
  quantity: number;
  billedQuantity: number;
  freeQuantity: number;
  baseAmountPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  utgstPaise: number;
  igstPaise: number;
  lots: Array<{
    batchId: string;
    quantity: number;
    billedQuantity: number;
    freeQuantity: number;
    unitPricePaise: number;
  }>;
}

export interface AllocatedWholesaleSourceLot {
  lineId: string;
  batchId: string;
  quantity: number;
  billedQuantity: number;
  freeQuantity: number;
  baseAmountPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  utgstPaise: number;
  igstPaise: number;
  grossAmountPaise: number;
  payablePaise: number;
}

/** Allocate captured B2B invoice components strictly against billed units; purely free lots carry zero monetary credit. */
export function allocateWholesaleSourceCredit(lines: WholesaleReturnSourceLine[], payablePaise: number): AllocatedWholesaleSourceLot[] {
  const allocate = (amount: number, rows: Array<{ id: string; weight: bigint }>) => {
    const total = rows.reduce((sum, row) => sum + row.weight, 0n);
    const value = whole(amount, "captured credit basis");
    if (!total && value) {
      throw new CommandError(409, "Captured wholesale credit basis has no billed allocation weight");
    }
    const parts = rows.map(row => ({
      id: row.id,
      amount: total ? (value * row.weight) / total : 0n,
      remainder: total ? (value * row.weight) % total : 0n,
    }));
    let remaining = value - parts.reduce((sum, row) => sum + row.amount, 0n);
    for (const part of [...parts].sort((a, b) => (a.remainder === b.remainder ? a.id.localeCompare(b.id, "en") : a.remainder > b.remainder ? -1 : 1))) {
      if (!remaining) break;
      part.amount++;
      remaining--;
    }
    return new Map(parts.map(part => [part.id, bounded(part.amount)]));
  };

  const ids = new Set<string>();
  const result: AllocatedWholesaleSourceLot[] = [];

  for (const line of lines) {
    const lineTotal = whole(line.quantity, "captured quantity", 1);
    const lineBilled = whole(line.billedQuantity, "captured billed quantity", 1);
    const lineFree = whole(line.freeQuantity, "captured free quantity", 0);
    if (lineBilled + lineFree !== lineTotal) {
      throw new CommandError(409, "Captured billed and free line quantities do not reconcile");
    }
    if (
      !line.lineId ||
      ids.has(line.lineId) ||
      !line.lots.length ||
      new Set(line.lots.map(lot => lot.batchId)).size !== line.lots.length ||
      line.lots.reduce((sum, lot) => sum + BigInt(lot.quantity), 0n) !== lineTotal ||
      line.lots.reduce((sum, lot) => sum + BigInt(lot.billedQuantity), 0n) !== lineBilled ||
      line.lots.reduce((sum, lot) => sum + BigInt(lot.freeQuantity), 0n) !== lineFree ||
      line.lots.some(lot => !Number.isSafeInteger(lot.billedQuantity) || !Number.isSafeInteger(lot.freeQuantity) || lot.billedQuantity < 0 || lot.freeQuantity < 0 || lot.billedQuantity + lot.freeQuantity !== lot.quantity)
    ) {
      throw new CommandError(409, "Captured wholesale return source quantities do not reconcile");
    }
    ids.add(line.lineId);

    const anyBilledPrice = line.lots.some(lot => lot.billedQuantity > 0 && lot.unitPricePaise > 0);
    const weights = line.lots.map(lot => ({
      id: lot.batchId,
      weight: anyBilledPrice
        ? whole(lot.billedQuantity, "captured billed lot quantity") * whole(lot.unitPricePaise, "captured billed selling price")
        : whole(lot.billedQuantity, "captured billed lot quantity"),
    }));
    const base = allocate(line.baseAmountPaise, weights);
    const cgst = allocate(line.cgstPaise, weights);
    const sgst = allocate(line.sgstPaise, weights);
    const utgst = allocate(line.utgstPaise, weights);
    const igst = allocate(line.igstPaise, weights);

    for (const lot of line.lots) {
      const b = base.get(lot.batchId)!;
      const c = cgst.get(lot.batchId)!;
      const s = sgst.get(lot.batchId)!;
      const u = utgst.get(lot.batchId)!;
      const i = igst.get(lot.batchId)!;
      result.push({
        lineId: line.lineId,
        batchId: lot.batchId,
        quantity: lot.quantity,
        billedQuantity: lot.billedQuantity,
        freeQuantity: lot.freeQuantity,
        baseAmountPaise: b,
        cgstPaise: c,
        sgstPaise: s,
        utgstPaise: u,
        igstPaise: i,
        grossAmountPaise: b + c + s + u + i,
        payablePaise: 0,
      });
    }
  }

  const anyGross = result.some(row => row.grossAmountPaise > 0);
  const payable = allocate(
    payablePaise,
    result.map(row => ({
      id: `${row.lineId}:${row.batchId}`,
      weight: BigInt(anyGross ? row.grossAmountPaise : row.billedQuantity),
    })),
  );
  return result.map(row => ({ ...row, payablePaise: payable.get(`${row.lineId}:${row.batchId}`)! }));
}

/** Cumulative credit over billed units returned; free-only returns preserve ₹0 credit and enforce scheme proportionality. */
export function cumulativeWholesaleSourceCredit(
  source: {
    soldBilledQuantity: number;
    soldFreeQuantity: number;
    baseAmountPaise: number;
    cgstPaise: number;
    sgstPaise: number;
    utgstPaise: number;
    igstPaise: number;
    payablePaise: number;
  },
  beforeBilled: number,
  beforeFree: number,
  billedQuantity: number,
  freeQuantity: number,
) {
  const maxBilled = whole(source.soldBilledQuantity, "sold billed quantity", 1);
  const maxFree = whole(source.soldFreeQuantity, "sold free quantity", 0);
  const startBilled = whole(beforeBilled, "previous returned billed quantity", 0);
  const startFree = whole(beforeFree, "previous returned free quantity", 0);
  const addBilled = whole(billedQuantity, "returned billed quantity", 0);
  const addFree = whole(freeQuantity, "returned free quantity", 0);

  if (addBilled + addFree < 1n) {
    throw new CommandError(400, "Returned quantity must be at least 1 unit");
  }
  if (startBilled + addBilled > maxBilled) {
    throw new CommandError(409, "Returned billed quantity exceeds the remaining billed quantity on this lot");
  }
  if (startFree + addFree > maxFree) {
    throw new CommandError(409, "Returned free quantity exceeds the remaining free quantity on this lot");
  }
  if (maxFree > 0n && (startBilled + addBilled) * maxFree > (startFree + addFree) * maxBilled) {
    throw new CommandError(409, "Returning scheme-billed units requires returning the proportional free units");
  }

  if (addBilled === 0n) {
    return {
      baseAmountPaise: 0,
      cgstPaise: 0,
      sgstPaise: 0,
      utgstPaise: 0,
      igstPaise: 0,
      grossAmountPaise: 0,
      payablePaise: 0,
      roundOffPaise: 0,
    };
  }

  const delta = (amount: number) => {
    const basis = whole(amount, "captured credit component");
    return bounded((basis * (startBilled + addBilled)) / maxBilled - (basis * startBilled) / maxBilled);
  };
  const baseAmountPaise = delta(source.baseAmountPaise);
  const cgstPaise = delta(source.cgstPaise);
  const sgstPaise = delta(source.sgstPaise);
  const utgstPaise = delta(source.utgstPaise);
  const igstPaise = delta(source.igstPaise);
  const payablePaise = delta(source.payablePaise);
  const grossAmountPaise = baseAmountPaise + cgstPaise + sgstPaise + utgstPaise + igstPaise;

  return {
    baseAmountPaise,
    cgstPaise,
    sgstPaise,
    utgstPaise,
    igstPaise,
    grossAmountPaise,
    payablePaise,
    roundOffPaise: payablePaise - grossAmountPaise,
  };
}
