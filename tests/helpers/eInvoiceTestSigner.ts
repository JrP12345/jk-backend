import crypto from "node:crypto";
import { computeNicExpectedIrn, formatSlashDate, paiseToInrNumber } from "../../utilities/pharmacyCompliance.ts";

export interface TestIrpKeypair {
  publicKeyPem: string;
  privateKeyPem: string;
}

export function createTestIrpKeypair(): TestIrpKeypair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

function signRs256Jwt(payload: Record<string, unknown>, privateKeyPem: string): string {
  const headerB64 = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" }), "utf8").toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput, "utf8");
  signer.end();
  const signatureB64 = signer.sign(privateKeyPem).toString("base64url");
  return `${signingInput}.${signatureB64}`;
}

export function signTestNicIrnEvidence(params: {
  privateKeyPem: string;
  sellerGstin: string;
  buyerGstin: string;
  docType: "INV" | "CRN" | "DBN";
  docNo: string;
  issuedAt: Date | string;
  totalValuePaise: number;
  ackNo?: string;
  ackDt?: string;
  timezone?: string;
  irnOverride?: string;
  qrOverrides?: Record<string, unknown>;
}) {
  const tz = params.timezone || "Asia/Kolkata";
  const sellerGstin = params.sellerGstin.trim().toUpperCase();
  const buyerGstin = params.buyerGstin.trim().toUpperCase();
  const docDt = formatSlashDate(params.issuedAt, tz);
  const totInvVal = paiseToInrNumber(params.totalValuePaise);
  const irn =
    params.irnOverride ??
    computeNicExpectedIrn({
      sellerGstin,
      issuedAt: params.issuedAt,
      docType: params.docType,
      docNo: params.docNo,
      timezone: tz,
    });
  const ackNo = params.ackNo || "11260000123456";
  const ackDt = params.ackDt || "2026-06-15 10:15:00";

  const qrClaims = {
    SellerGstin: sellerGstin,
    BuyerGstin: buyerGstin,
    DocNo: params.docNo,
    DocTyp: params.docType,
    DocDt: docDt,
    TotInvVal: totInvVal,
    ItemCnt: 1,
    MainHsnCode: "3004",
    Irn: irn,
    IrnDt: ackDt,
    ...(params.qrOverrides || {}),
  };

  const signedQrCode = signRs256Jwt({ iss: "NIC", data: JSON.stringify(qrClaims) }, params.privateKeyPem);
  const signedInvoice = signRs256Jwt(
    {
      iss: "NIC",
      data: JSON.stringify({
        Irn: irn,
        AckNo: ackNo,
        AckDt: ackDt,
        SellerDtls: { Gstin: sellerGstin },
        BuyerDtls: { Gstin: buyerGstin },
        DocDtls: { Typ: params.docType, No: params.docNo, Dt: docDt },
        ValDtls: { TotInvVal: totInvVal },
      }),
    },
    params.privateKeyPem,
  );

  return {
    irn,
    ackNo,
    ackDt,
    signedQrCode,
    signedInvoice,
  };
}
