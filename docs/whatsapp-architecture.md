# Ekavyu WhatsApp architecture

Ekavyu uses Meta Cloud API and runs delivery in an independent process built from the backend image. Fastify owns tenant authorization, patient communication policy, sender configuration and signed webhook ingress. MongoDB provides encrypted outbox and inbox records. The worker owns provider dispatch, retry timing and callback reconciliation. Next.js uses the existing authenticated backend APIs for settings and status.

## Architecture decision

| Approach | Scaling and isolation | Infrastructure and maintenance |
| --- | --- | --- |
| A. API and inline processing | Delivery consumes API resources and scales with Fastify. Inline mode is useful for local development. | One process with minimal setup. A restart interrupts both workloads. |
| B. Independent backend worker | Scale processing independently with Mongo leases and deduplication. Delivery errors and worker restarts leave clinical API requests available. | Reuses the backend image, MongoDB, Redis and existing deployment. The worker still shares the backend data and release boundary. |
| C. Independent WhatsApp service | Independent provider deployments and a narrower data-access boundary are possible with separate ownership. | Requires versioned contracts, service identity, credential transfer or a dedicated secret store, and reliable reconciliation across two systems. Adds operational cost and a network hop. |

Choose B for launch. Tenant and branch authorization, consent, payment evidence and secure document access already belong to the backend. A second service would either duplicate these checks or call back to the backend before processing. The current worker can move to a dedicated host using the same image, database and Redis configuration. Revisit the service boundary when measured workload or ownership requirements justify a separate provider runtime.

```mermaid
flowchart LR
    UI[Next.js settings and CRM] --> API[Fastify API]
    Core[Booking, queue, prescriptions, billing and CRM] --> Events[Durable domain events]
    Events --> Policy[Tenant and patient communication policy]
    Policy --> Outbox[(Encrypted Mongo outbox)]
    API --> Accounts[(Sender settings and templates)]
    Outbox --> Worker[Independent outbound worker]
    Accounts --> Worker
    Worker --> Meta[Meta Cloud API]
    Meta --> Webhook[Fastify signed webhook ingress]
    Webhook --> Inbox[(Encrypted Mongo webhook inbox)]
    Inbox --> Worker
    Worker --> Ledger[(Delivery ledger and inbound review)]
    Ledger --> API
```

## Message lifecycle

1. Business workflows record durable events with a stable business key. Eligible notifications are written to the encrypted outbox with organization and relevant patient, branch and source-state metadata. Patient communication policy validates consent and recipient identity before queueing and again before dispatch.
2. A worker claims the due row with a renewable Mongo lease and resolves the tenant's saved sender. The sender is shared, dedicated or paused. The worker applies recipient opt-out and template checks, uses the configured credentials and records a dispatch intent before POSTing to Meta. Documents use the existing trusted-origin checks and provider upload path where applicable.
3. A successful POST records provider acceptance. Signed delivery callbacks update sent, delivered, read or failed status. Retryable and definitive rejections follow the existing queue policy. Unknown acceptance requires reconciliation because repeating the POST can duplicate a message.
4. Fastify authenticates callbacks against the original body, resolves the registered WABA and phone and writes deduplicated inbox jobs before acknowledgment. The worker applies callbacks, encrypts retained inbound messages, honors STOP and START and routes eligible patient replies through the existing CRM review flow. Shared-sender replies that lack definitive ownership require explicit routing.
5. The settings panel displays scoped status and masked delivery history on polling. The server distinguishes queued work, provider acceptance and confirmed delivery. CRM keeps branch-specific authority over inbound history and routing.

## Tenant and privacy boundaries

- Tenant settings actions require authorized organization context. Platform settings belong to root. Shared sender verification tokens stay in the platform settings interface. Dedicated verification tokens require organization settings authority. Access tokens and app secrets remain write-only in the browser.
- Pausing a tenant sender prevents new delivery attempts while retaining configuration and allowing the tenant to inspect past delivery results. Previously sent messages can still receive status updates. Pause does not revoke the Meta token or unsubscribe the Meta app.
- Outbox payloads are encrypted and excluded from ordinary query projections. Scoped duplicate detection checks the existing delivery's kind, organization and patient. Status history returns masked numbers. Delivery receipts are bound to the provider sender identity recorded at dispatch.
- The shared sender's STOP state applies across sends from that sender. Dedicated STOP state is organization-scoped. Clinical consent and sender opt-out serve distinct purposes and are both required where applicable.
- Keep new healthcare notifications generic and link to authenticated views. Provider policy requires opt-in, honoring opt-outs, and approved templates for business-initiated messages. The policy also restricts use for health information where applicable rules require stronger safeguards. [WhatsApp Business Messaging Policy](https://business.whatsapp.com/policy)

## Business coverage

| Workflow | Current path |
| --- | --- |
| Registration | Patient and relationship creation. Channel consent is captured separately. |
| Booking, rescheduling, cancellation and disruptions | Durable appointment communication events and current visit-state checks. |
| Appointment reminders | Optional tenant setting, off by default. The worker queues a reminder 23–24 hours before a confirmed time-slot appointment and rechecks eligibility before sending. |
| OPD and queue | Existing visit and queue communication events and authorized manual tracker sends. |
| Prescriptions | Existing consent-checked document dispatch and secure printable link. |
| Billing and payments | Paid visit receipts and secure billing access. Payment-due outreach is a separate workflow. |
| Follow-up | CRM care follow-up, feedback and contact workflows enforce their own consent requirements. |
| Pharmacy | Pharmacy reminders use separate customer and consent records and currently send by email. |
| Diagnostics | Result handoff uses the internal patient inbox. WhatsApp requires purpose-specific approval, consent and a source-pinned secure-link flow. |
| Administration | Settings expose sender health and delivery history. Root outbox operations provide guarded recovery. |

## Deployment and operating cost

Use the existing backend Compose stack and deploy one `outbound-message-worker` alongside Fastify. The worker runs `dist/workers/outboundMessageWorker.js`, has a readiness probe on internal port 5002, restart policy and a 60-second container drain allowance. Set `RUN_INLINE_JOBS=false` for the API when running the dedicated worker. API and worker need the same data encryption configuration plus access to existing MongoDB and Redis. Configure `PUBLIC_API_BASE_URL`, the supported `WHATSAPP_API_VERSION` and sender credentials as described in the [WhatsApp setup](whatsapp-setup.md). Both Compose stacks pass `MAX_WHATSAPP_CONCURRENCY` to the API and worker and default it to 3.

With spare capacity on the existing host and database, the estimated incremental fixed hosting cost at launch is ₹0 per month. This estimate assumes no new managed resources or plan upgrade. Variable charges depend on delivered message category, recipient market and volume tier. Estimate this as the sum of billable delivered messages in each category and market multiplied by the applicable rate. Add database, network or compute upgrades when measured load warrants them. Ekavyu prepaid credits are a separate product balance. [Meta platform pricing](https://business.whatsapp.com/products/platform-pricing)

Track oldest due message, webhook backlog age, retries, ambiguous outcomes and provider throttling before adding worker replicas. Move processing to its own host if the worker competes with API latency or memory. Additional replicas increase Mongo connections and provider traffic, so size the pool and sender throughput together. Split transport into a separate data boundary only after defining versioned commands and status events, per-service identity and permissions, and a way to reauthorize patient messages without broad access to clinical collections.

## Rollout and rollback

Review indexes on the target environment and deploy the API and worker from the same image revision, followed by the frontend. Keep inbound callbacks available during ordinary changes so Meta can retry transient failures. Development uses the current schema with fresh fixtures.

For a release rollback, pause sending for affected tenants, drain the worker and redeploy the previous compatible API, worker and frontend together. Keep encrypted inbox, outbox, delivery ledger and encryption keys. Review pending and accepted records before resuming. A previous image can ignore newly added sender metadata, so rolling back also removes the corresponding callback isolation protection. Prefer fixing forward when that boundary is involved. Never replay ambiguous acceptance as an automatic rollback step.

## Launch validation

Repository integration tests use synthetic tenants and mocked or sandboxed provider behavior. Live validation requires a Meta test account, HTTPS webhook, approved templates and a test handset. Exercise connection verification, credential expiry, approved template delivery, STOP and START, duplicate callbacks, delayed receipts, delivery recovery after a worker restart and continued booking and billing while the worker is offline.

The settings interface synchronizes Meta-approved templates and polls delivery health. Template authoring and approval take place in WhatsApp Manager. Existing root replay remains the operator recovery path. Broadening recovery to tenant operators requires explicit permission and source-state checks in the replay operation.

Complete account lifecycle hardening before self-service onboarding at scale. WABA uniqueness is indexed within organization records, while platform-versus-organization assignment still uses a cross-collection check. Serialize setup operationally until that reservation is atomic. A connection test or template sync can also finish after credentials are replaced. Wait for active setup actions to finish before rotating credentials and resync the new sender. Callbacks for already dispatched messages can reconcile after a mode change when the sender identifiers remain configured. After replacing a sender identity, only events already authenticated and persisted under the former configuration can be processed.

The reminder job processes bounded batches within the scheduling window. Measure due-volume and scan lag before raising throughput. Large tenants can consume more of a shared batch, and an outage spanning the entire reminder window can skip that reminder. Use the existing visit records and queue metrics to assess coverage.
