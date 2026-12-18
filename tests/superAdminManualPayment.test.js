/**
 * @fileoverview Superadmin records a payment received outside MercadoPago.
 */

const mongoose = require("mongoose");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test_jwt_secret_123";
process.env.ADMIN_SETUP_KEY = "test_setup_key_123";
process.env.AUTH_BOOTSTRAP_ENABLED = "true";
process.env.CORS_ORIGINS = "http://localhost:5173";

const { createApp } = require("../src/app");
const Tenant = require("../src/models/tenant.model");
const User = require("../src/models/user.model");
const Payment = require("../src/models/payment.model");
const AuditLog = require("../src/models/auditLog.model");

let mongoServer;
let app;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

const userToken = async (tenant, email, isSuperAdmin) => {
  const user = await User.create({
    tenant: tenant._id,
    fullName: email,
    email,
    passwordHash: "not-used",
    role: "admin",
    isSuperAdmin,
  });
  return jwt.sign({ userId: user._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
};

describe("superadmin records a manual payment", () => {
  it("refuses a non-superadmin", async () => {
    const tenant = await Tenant.create({ name: "Manual NoSA", plan: "app_base" });
    const token = await userToken(tenant, "nosa@test.local", false);

    const res = await request(app)
      .post(`/api/superadmin/tenants/${tenant._id}/payments`)
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", "10.10.0.1")
      .send({ amount: 100 });

    expect(res.status).toBe(403);
  }, 30000);

  it("rejects an amount that is not a positive number", async () => {
    const tenant = await Tenant.create({ name: "Manual BadAmount", plan: "app_base" });
    const token = await userToken(tenant, "sa-bad@test.local", true);

    for (const amount of [0, -5, "abc", undefined]) {
      const res = await request(app)
        .post(`/api/superadmin/tenants/${tenant._id}/payments`)
        .set("Authorization", `Bearer ${token}`)
        .set("X-Forwarded-For", "10.10.0.2")
        .send({ amount });
      expect(res.status).toBe(400);
    }
  }, 30000);

  it("records the payment, extends the subscription and keeps the trial", async () => {
    const trialEndsAt = new Date(Date.now() + 5 * 864e5);
    const tenant = await Tenant.create({ name: "Manual Ok", plan: "app_base", trialEndsAt });
    const token = await userToken(tenant, "sa-ok@test.local", true);

    const res = await request(app)
      .post(`/api/superadmin/tenants/${tenant._id}/payments`)
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", "10.10.0.3")
      .send({ amount: 15000, months: 3, note: "Transferencia" });

    expect(res.status).toBe(201);

    const payment = await Payment.findOne({ tenant: tenant._id }).lean();
    expect(payment.amount).toBe(15000);
    expect(payment.status).toBe("approved");
    expect(payment.paymentMethod).toBe("manual");

    const updated = await Tenant.findById(tenant._id).lean();
    expect(updated.billing.paymentStatus).toBe("paid");
    expect(updated.trialEndsAt).toEqual(trialEndsAt);

    const days = (updated.billing.subscriptionEndsAt - updated.billing.subscriptionStartedAt) / 864e5;
    expect(days).toBeGreaterThan(85);
    expect(days).toBeLessThan(93);

    const audit = await AuditLog.findOne({ tenant: tenant._id, action: "tenant.payment_recorded" }).lean();
    expect(audit.details.amount).toBe(15000);
  }, 30000);
});
