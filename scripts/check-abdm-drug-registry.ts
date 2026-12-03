import { AbdmDrugRegistryClient } from "../services/AbdmDrugRegistryClient.ts";

const clientId = process.env.ABDM_DRUG_REGISTRY_SANDBOX_CLIENT_ID;
const clientSecret = process.env.ABDM_DRUG_REGISTRY_SANDBOX_CLIENT_SECRET;

if (!clientId || !clientSecret) {
  console.error("Set both ABDM Drug Registry sandbox credential variables.");
  process.exitCode = 1;
} else {
  try {
    const client = new AbdmDrugRegistryClient({ clientId, clientSecret });
    const query = process.argv[2] || "Dolo 650";
    const result = await client.search(query);
    const matches = result.drugDetails.map((row: { brandIdentifier?: string; brandName?: string }) => ({
      id: row.brandIdentifier,
      name: row.brandName,
    }));
    console.log(JSON.stringify({ query, count: result.count, matches }));
  } catch {
    console.error("ABDM sandbox lookup failed. Verify endpoint access and sandbox credentials.");
    process.exitCode = 1;
  }
}
