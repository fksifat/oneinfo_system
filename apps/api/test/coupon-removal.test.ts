import Fastify from "fastify";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { issueOperatorToken } from "../src/auth.js";
import { auditLogs, storeCoupons } from "../src/db/schema.js";
import { orderRoutes } from "../src/routes/orders.js";

const mocks = vi.hoisted(() => ({ operator: vi.fn(), remove: vi.fn(), audit: vi.fn(), transaction: vi.fn() }));
vi.mock("../src/db/client.js", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: mocks.operator }) }) }),
    transaction: mocks.transaction,
  },
}));

const operatorId = "b8b42888-65bd-433d-aebf-81f58b96a81f";
const url = "/api/v1/orders/admin/coupons/save-20";
const app = Fastify().register(orderRoutes, { prefix: "/api/v1/orders" });
afterEach(() => vi.resetAllMocks());
afterAll(async () => { await app.close(); });

async function operatorHeaders(role: "SUPER_ADMIN" | "AUDITOR") {
  const email = "operator@example.com";
  mocks.operator.mockResolvedValue([{ id: operatorId, email, role, active: true }]);
  const token = await issueOperatorToken({ operatorId, email, role });
  return { authorization: `Bearer ${token}` };
}

it("requires a super administrator and a valid coupon code before deleting", async () => {
  expect((await app.inject({ method: "DELETE", url })).statusCode).toBe(401);
  const auditor = await operatorHeaders("AUDITOR");
  expect((await app.inject({ method: "DELETE", url, headers: auditor })).statusCode).toBe(403);
  const admin = await operatorHeaders("SUPER_ADMIN");
  expect((await app.inject({ method: "DELETE", url: `${url}!`, headers: admin })).statusCode).toBe(400);
  expect(mocks.transaction).not.toHaveBeenCalled();
});

it("deletes the coupon and audits the removal once across retries", async () => {
  const headers = await operatorHeaders("SUPER_ADMIN");
  const remove = vi.fn(() => ({ where: () => ({ returning: mocks.remove }) }));
  const insert = vi.fn(() => ({ values: mocks.audit }));
  const transaction = { delete: remove, insert };
  mocks.transaction.mockImplementation(work => work(transaction));
  mocks.remove.mockResolvedValueOnce([{ code: "SAVE-20", percent: 20, active: true }]).mockResolvedValueOnce([]);

  const removeCoupon = () => app.inject({ method: "DELETE", url, headers });
  const response = await removeCoupon();
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ code: "SAVE-20" });
  expect((await removeCoupon()).statusCode).toBe(200);

  expect(remove).toHaveBeenCalledWith(storeCoupons);
  expect(insert).toHaveBeenCalledWith(auditLogs);
  expect(mocks.audit).toHaveBeenCalledOnce();
  expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({
    actorId: operatorId, action: "STORE_COUPON_REMOVED", targetId: "SAVE-20",
    metadata: { percent: 20, active: true },
  }));
});
