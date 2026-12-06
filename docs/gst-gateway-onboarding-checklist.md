# Ekavyu Pharmacy GST e-Invoice (IRP) & E-Way Bill Gateway Onboarding Checklist

This guide defines the approved integration routes, cost structure, technical prerequisites, and manual portal steps required before enabling automated live sandbox or production GST e-Invoice / E-Way Bill submission in Ekavyu.

> **Important Safeguard:** Never enter live production credentials into the `sandbox` profile, and never use `sandbox` credentials for statutory production invoices. Manual portal JSON export + signed QR/IRN verification (`manual_portal`) remains enabled at ₹0 cost regardless of API gateway status.

---

## 1. Integration Route Decision Matrix

| Adapter (`providerType`) | Integration Route | Eligibility & AATO Policy | Tenant Static IP Required | Upfront & Recurring Cost Structure | Best Fit in Ekavyu |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`manual_portal`** (Built-in fallback) | NIC v1.03 JSON export + offline QR/IRN upload | All Regular GST taxpayers | None | **₹0 forever** | Low-volume wholesale pharmacies or disaster recovery when APIs are down or unconfigured |
| **`taxpro_gsp`** | Chartered Info / TaxPro GSP passthrough (`/eivital/v1.04`, `/eicore/v1.03`, `/eiewb/v1.03`, `/ewaybillapi/v1.03`) | All Regular GST taxpayers (ideal **below ₹100 Cr AATO**) | **No** (tenant connects via Ekavyu + GSP ASP account) | **₹0 ASP Sandbox** (`gstsandbox.charteredinfo.com`); pay-per-pack / low-volume GSP API plan for production | **Primary automated route** for independent and small/mid pharmacy chains without NIC direct turnover |
| **`sandbox_co_in`** | Quicko Sandbox.co.in 2-step JWT REST API | All Regular GST taxpayers | **No** | Self-serve **₹0 14-day developer sandbox** (`test-api.sandbox.co.in`); tiered monthly API subscription for production | Fast developer prototyping and low-touch GSP onboarding |
| **`cleartax_compatible`** | ClearTax / Clear managed GSP v2/v3 REST API | Enterprises onboarding via Clear GSP | **No** | Commercial enterprise SaaS subscription directly with Clear | Multi-branch enterprise pharmacies already contracted with ClearTax |
| **`nic_irp_v1`** | Direct NIC IRP (`eivital` / `eicore`) + Direct NIC EWB (`ewaybillapi`) | Restricted by NIC/GSTN policy to taxpayers with **AATO >= ₹100 Cr** (or >= 10,000 monthly txns for EWB direct API) | **Yes** (up to **4 static Indian IPv4** addresses whitelisted on NIC portal) | NIC API license fee is ₹0, plus cloud static NAT egress IPv4 infrastructure cost | Enterprise pharmacy distributors meeting the NIC ₹100 Cr turnover / volume threshold |
| **`generic_gsp_rest`** | Custom GSP REST bridge | Custom internal proxy or bespoke GSP | Depends on target host | Depends on bridge contract | Controlled custom GSP proxies using Ekavyu normalized REST contracts |

### Official Government Policy Constraints (NIC / GSTN)

1. **Direct NIC API Eligibility (`< ₹100 Cr AATO`)**: NIC/GSTN hides the Direct API registration option on `einvoice1.gst.gov.in` and `ewaybillgst.gov.in` for taxpayers under ₹100 Cr AATO. Those tenants **must** use **`Through GSP`** API credentials via an approved GSP (`taxpro_gsp`, `sandbox_co_in`, or `cleartax_compatible`), or use Ekavyu's built-in `manual_portal` JSON workflow.
2. **E-Invoice Threshold**: Mandatory for registered taxpayers crossing the notified GST e-Invoicing AATO threshold (currently ₹5 Cr+ for B2B `INV`, Credit Notes `CRN`, and Debit Notes `DBN`).
3. **E-Way Bill Rule 138 Threshold**: Required for goods movement above ₹50,000 consignment value (subject to state-specific intrastate thresholds). Consignments covered by an IRN can generate integrated EWBs, whereas B2C consignments >= ₹50,000, Delivery Challans (`CHL`), and Purchase Returns (`DBN` / outward return movements) require standalone E-Way Bill generation.
4. **IP Allowlisting & Approval SLA (Direct NIC / ASP Whitelisting)**:
   - Up to **4 static public Indian IPv4** addresses per account.
   - NIC IP allowlisting approval takes approximately **4 to 5 working days** after submission of formal test sign-off.
5. **NIC Error Cooldown Compliance**: Repeated invalid calls trigger NIC cooldowns. Ekavyu automatically enforces a per-branch sliding-window rate limiter (`PHARMACY_GATEWAY_RATE_LIMIT_PER_MINUTE`, default `60/min`) and pauses automated retries for `30s` after repeated validation/auth errors (`PHARMACY_GATEWAY_ERROR_STREAK_LIMIT`, default `5`).

---

## 2. Platform & Ops Environment Prerequisites (Backend)

Configure these environment variables on the Ekavyu backend before testing external sandboxes or going live:

- [ ] `DATA_ENCRYPTION_KEY`: High-entropy production secret used for AES-256-GCM encryption of stored GSP/IRP client secrets and taxpayer API passwords. Required when `NODE_ENV=production`.
- [ ] `NIC_IRP_SANDBOX_PUBLIC_KEY_PEM`: Official NIC/IRP RSA-2048 public key PEM downloaded from the NIC sandbox developer portal (used by `nic_irp_v1` and `taxpro_gsp` when encrypting `Password` and `AppKey`).
- [ ] `NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM`: Official NIC/IRP RSA-2048 public key PEM downloaded from the NIC production portal (never reuse the sandbox key in production).
- [ ] `REDIS_URL`: Recommended for multi-instance production deployments so rate-limit windows and validation error streak cooldowns (`pharmacyGatewayThrottle.ts`) share state across worker pods.
- [ ] `RUN_INLINE_JOBS=true` **or** run the dedicated worker entrypoint (`workers/outboundMessageWorker.ts` + `workers/domainEventWorker.ts`) so `complianceReconciliationJob` and `DomainEventDeliveryWorker` automatically recover `reconciliation_required` IRNs and EWBs after network timeouts.
- [ ] Outbound NAT Static IPv4 Egress (only required if Ekavyu acts as ASP or connects via `nic_irp_v1` direct IP allowlisting).
- [ ] Optional host overrides (`PHARMACY_IRP_ALLOWED_SANDBOX_HOSTS`, `PHARMACY_IRP_ALLOWED_PRODUCTION_HOSTS`): Leave unset to restrict connections strictly to verified NIC / TaxPro / Sandbox.co.in / ClearTax official hosts.

---

## 3. Documents & Portal Setup Required Before Live Sandbox / Production Testing

### A. Ekavyu Operator GSP / ASP Account (Platform Level)
1. **Recommended Free/Low-Cost Route (`taxpro_gsp`)**:
   - Register at Chartered Info TaxPro ASP portal (`crm.gstefiling.co.in/AspRegistration`) using company GSTIN/PAN, contact email, and mobile verification to receive Sandbox `aspid` (`clientId`), ASP `password` (`clientSecret`), and test sandbox GSTIN credentials for `https://gstsandbox.charteredinfo.com`.
   - For production volume, purchase an entry TaxPro ASP API pack and note production hosts (`https://einvapi.charteredinfo.com` / IRP2 mirror hosts).
2. **Alternative Quick Sandbox Route (`sandbox_co_in`)**:
   - Register at Sandbox.co.in developer console to obtain `x-api-key` (`clientId`) and `x-api-secret` (`clientSecret`) against `https://test-api.sandbox.co.in`. Switch to an active paid plan for `https://api.sandbox.co.in`.

### B. Per-Pharmacy Tenant GST Portal Setup (Zero Additional Government Fee)
Each pharmacy branch using automated `gsp_api` mode needs:
1. Valid active **Regular GSTIN** configured in Ekavyu `PharmacyTaxProfile` (matching `gateway.gstin` 1:1) with a valid **6-digit branch PIN code** and Drug Licence details.
2. Authorised Signatory access to the GST / NIC portals (OTP to registered mobile):
   - **e-Invoice Portal (`einvoice1.gst.gov.in`)**:
     - Log in -> `API Registration` -> `User Credentials` -> `Create API User`.
     - Select **`Through GSP`**.
     - Choose the matching approved GSP name (e.g., *Chartered Information Systems Pvt. Ltd.* for `taxpro_gsp`, *Quicko* for `sandbox_co_in`, *Defmacro / ClearTax* for `cleartax_compatible`).
     - Set Taxpayer API `Username` and `Password` (enter these in Ekavyu's *IRP / GSP API Username* & *IRP / GSP API Password* fields).
   - **E-Way Bill Portal (`ewaybillgst.gov.in`)** (needed if generating standalone Part-A / Delivery Challan / B2C >= ₹50k EWBs via GSP):
     - Log in -> `Registration` -> `For GSP` -> add the same GSP and set GSP EWB API `Username` and `Password`.
3. **If Direct NIC API (`nic_irp_v1`, AATO >= ₹100 Cr only)**:
   - Submit static public Indian IPv4 address(es) (max 4 IPs) via NIC portal.
   - Complete sandbox test cases and submit the signed **Test Summary Report** to NIC helpdesk (`einv.api@gov.in` / `ewaybill.api.helpdesk@gmail.com`) and wait **4 to 5 working days** for production IP/client credential activation.

---

## 4. Sandbox Qualification Scenarios (Verify Before Switching to Production)

1. Run Ekavyu's automated contract & qualification suite locally / in CI (no live portal calls required):
   - `npm test -- tests/pharmacyGatewayQualification.test.ts` (verifies all 5 adapters, RSA Password+AppKey encryption, 2-step token caching, duplicate/timeout reconciliation, rate limits/cooldowns, sandbox/prod isolation, and `manual_portal` continuity).
2. Once sandbox GSP credentials are entered in **Branch Settings -> GST e-Invoice & E-Way Bill API Gateway** (`environment = sandbox`):
   - Click **Test Connection** and verify HTTP 200 handshake, token expiry timestamp, and non-fallback RSA key source (`env_sandbox`) where applicable.
   - Execute end-to-end sandbox UAT in **Wholesale POS / Dispatch**:
     - [ ] B2B `INV` IRN generation + verify *"Sandbox Test Proof"* warning badge renders.
     - [ ] `CRN` (Credit Note) and `DBN` (Debit Note / Financial Note) IRN generation.
     - [ ] IRN Lookup / Reconciliation (`GetIRNByDocDetails`) & 24-hour IRN Cancellation.
     - [ ] Integrated E-Way Bill by IRN (`ewb_by_irn`) + Standalone E-Way Bill (Delivery Challan `CHL` or B2C `>= ₹50,000`).
     - [ ] E-Way Bill Part-B vehicle update, validity extension (`EXTEND_VALIDITY`), and cancellation.
     - [ ] Inspect **Status & Call Logs** tab to confirm 0 unresolved `reconciliation_required` records and clean scrubbed audit traces.

---

## 5. Manual Approvals & Steps Required Before Production Activation

Before switching a branch's `Environment` dropdown from `sandbox` to `production`:

1. Confirm all 5 items in Ekavyu's **Status & Call Logs -> Pre-Live Onboarding Readiness Checks** pass cleanly for the target branch.
2. Confirm `NIC_IRP_PRODUCTION_PUBLIC_KEY_PEM` (official NIC production RSA certificate) is loaded in backend environment configuration if using `nic_irp_v1` or `taxpro_gsp`.
3. Confirm commercial GSP subscription/pack is active (`taxpro_gsp` / `sandbox_co_in` / `cleartax_compatible`) **or** NIC production IP whitelisting + Test Summary Report approval email has been received (`nic_irp_v1`).
4. Obtain branch tenant GSTIN **"Through GSP"** production username/password from `einvoice1.gst.gov.in` and `ewaybillgst.gov.in`.
5. Save production credentials in Ekavyu with confirmation checked, run **Test Connection** once in `production`, and verify the handshake test returns `ok: true` with `testedEnvironment: "production"` before enabling automated production submission.
