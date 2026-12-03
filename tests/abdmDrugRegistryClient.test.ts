import { expect, it, vi } from "vitest";
import { AbdmDrugRegistryClient } from "../services/AbdmDrugRegistryClient.ts";

it("uses the documented sandbox session, search and brand-detail contract", async () => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ accessToken: "fixture", expiresIn: 300 }))
    .mockResolvedValueOnce(Response.json({ count: 1, drugDetails: [{ brandIdentifier: "123" }] }))
    .mockResolvedValueOnce(Response.json({ brand: { identifier: "123", name: "Fixture brand" } }));
  const client = new AbdmDrugRegistryClient({ clientId: "fixture-id", clientSecret: "fixture-secret" }, request);
  expect(await client.search("Dolo 650")).toMatchObject({ count: 1 });
  expect(await client.brand("123")).toMatchObject({ brand: { identifier: "123" } });
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    "https://live.abdm.gov.in/api/hiecm/gateway/v3/sessions",
    "https://drugregistrysbx.abdm.gov.in/drug-registry/v1/search?q=Dolo+650&page=0&limit=10",
    "https://drugregistrysbx.abdm.gov.in/drug-registry/v1/brand/123",
  ]);
  expect(request.mock.calls[1][1]?.headers).toMatchObject({ Authorization: "Bearer fixture" });
  await expect(client.brand("../123")).rejects.toMatchObject({ statusCode: 400 });
  expect(request).toHaveBeenCalledTimes(3);
});
