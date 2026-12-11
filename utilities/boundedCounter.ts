import { Counter } from "../models/Counter.ts";

/** Advance an initialized series in one write. Initialize lazily on first use. */
export async function advanceBoundedCounter(id: string, maximum: number, count = 1) {
  const advance = () => Counter.findOneAndUpdate(
    { id, seq: { $gte: 0, $lte: maximum - count } },
    { $inc: { seq: count } },
    { returnDocument: "after" },
  );
  const existing = await advance();
  if (existing) return existing;
  await Counter.updateOne({ id }, { $setOnInsert: { seq: 0 } }, { upsert: true });
  return advance();
}
