export interface ParsedGs1Qr {
  rawQr: string;
  gtin?: string;
  batchNumber?: string;
  expiry?: { precision: "day" | "month"; value: string };
  serial?: string;
}

function parseYyMmDd(raw: string): { precision: "day" | "month"; value: string } | undefined {
  if (!/^\d{6}$/.test(raw)) return undefined;
  const yy = Number(raw.slice(0, 2));
  const mm = Number(raw.slice(2, 4));
  const dd = Number(raw.slice(4, 6));
  if (mm < 1 || mm > 12 || dd > 31) return undefined;
  const year = 2000 + yy;
  const monthStr = String(mm).padStart(2, "0");
  if (dd === 0) {
    return { precision: "month", value: `${year}-${monthStr}` };
  }
  const dayStr = String(dd).padStart(2, "0");
  return { precision: "day", value: `${year}-${monthStr}-${dayStr}` };
}

/**
 * Parses CDSCO Rule 96 (G.S.R. 823(E)) GS1 DataMatrix / QR payloads in either
 * HRI parenthesized format `(01)...(10)...(17)...(21)...` or raw FNC1/GS (`\x1d`) format.
 */
export function parseGs1Qr(input: string): ParsedGs1Qr {
  const rawQr = input.trim();
  const out: ParsedGs1Qr = { rawQr };
  if (!rawQr) return out;

  if (rawQr.includes("(01)") || rawQr.includes("(10)") || rawQr.includes("(17)") || rawQr.includes("(21)")) {
    const hriRegex = /\((01|10|17|21)\)([^(]+)/g;
    let match: RegExpExecArray | null;
    while ((match = hriRegex.exec(rawQr)) !== null) {
      const ai = match[1];
      const val = match[2].replace(/\x1d/g, "").trim();
      if (ai === "01" && /^\d{14}$/.test(val)) out.gtin = val;
      else if (ai === "10" && val) out.batchNumber = val.slice(0, 20);
      else if (ai === "17") out.expiry = parseYyMmDd(val.slice(0, 6));
      else if (ai === "21" && val) out.serial = val.slice(0, 20);
    }
    return out;
  }

  // Raw GS1 element string without parentheses (FNC1 / GS \x1d separates variable-length fields)
  let pos = 0;
  const clean = rawQr.replace(/^\]d2|^\]Q3/, "");
  while (pos < clean.length) {
    if (clean[pos] === "\x1d") {
      pos += 1;
      continue;
    }
    const ai = clean.slice(pos, pos + 2);
    if (ai === "01" && pos + 16 <= clean.length) {
      const gtin = clean.slice(pos + 2, pos + 16);
      if (/^\d{14}$/.test(gtin)) out.gtin = gtin;
      pos += 16;
    } else if (ai === "17" && pos + 8 <= clean.length) {
      out.expiry = parseYyMmDd(clean.slice(pos + 2, pos + 8));
      pos += 8;
    } else if (ai === "10" || ai === "21") {
      const gsIdx = clean.indexOf("\x1d", pos + 2);
      const end = gsIdx === -1 ? clean.length : gsIdx;
      const val = clean.slice(pos + 2, end).trim();
      if (ai === "10" && val) out.batchNumber = val.slice(0, 20);
      if (ai === "21" && val) out.serial = val.slice(0, 20);
      pos = gsIdx === -1 ? clean.length : gsIdx + 1;
    } else {
      break;
    }
  }
  return out;
}
