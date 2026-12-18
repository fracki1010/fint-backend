/**
 * @fileoverview A paid subscription ends the trial (trialEndsAt cleared), on both payment paths.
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
const {
  processApprovedPayment,
} = require("../src/controllers/paymentController");
const Tenant = require("../src/models/tenant.model");
const User = require("../src/models/user.model");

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

const trialTenant = (name) =>
  Tenant.create({
    name,
    plan: "app_base",
    complements: [],
    trialEndsAt: new Date(Date.now() + 5 * 864e5),
  });

describe("paid subscription ends the trial", () => {
  it("superadmin marking billing paid clears the trial", async () => {
    const tenant = await trialTenant("Trial Manual");
    const superAdmin = await User.create({
      tenant: tenant._id,
      fullName: "Root",
      email: "root@test.local",
      passwordHash: "not-used",
      role: "admin",
      isSuperAdmin: true,
    });
    const token = jwt.sign(
      { userId: superAdmin._id.toString() },
      process.env.JWT_SECRET,
      { expiresIn: "1h" },
    );

    const res = await request(app)
      .patch(`/api/superadmin/tenants/${tenant._id}`)
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", "10.9.0.1")
      .send({ billing: { paymentStatus: "paid" } });

    expect(res.status).toBe(200);
    const updated = await Tenant.findById(tenant._id).lean();
    expect(updated.trialEndsAt).toBeNull();
    expect(updated.trialConvertedAt).toBeInstanceOf(Date);
  }, 30000);

  it("a pending billing update keeps the trial", async () => {
    const tenant = await trialTenant("Trial Pending");
    const superAdmin = await User.create({
      tenant: tenant._id,
      fullName: "Root Two",
      email: "root2@test.local",
      passwordHash: "not-used",
      role: "admin",
      isSuperAdmin: true,
    });
    const token = jwt.sign(
      { userId: superAdmin._id.toString() },
      process.env.JWT_SECRET,
      { expiresIn: "1h" },
    );

    await request(app)
      .patch(`/api/superadmin/tenants/${tenant._id}`)
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", "10.9.0.2")
      .send({ billing: { paymentStatus: "pending" } });

    const updated = await Tenant.findById(tenant._id).lean();
    expect(updated.trialEndsAt).toBeInstanceOf(Date);
  }, 30000);

  it("an approved Mercado Pago payment clears the trial", async () => {
    const tenant = await trialTenant("Trial Webhook");

    await processApprovedPayment({
      id: 987654321,
      status: "approved",
      external_reference: JSON.stringify({
        tenantId: tenant._id.toString(),
        complements: ["bancos"],
        totalPrice: 100,
      }),
      transaction_amount: 100,
      currency_id: "ARS",
    });

    const updated = await Tenant.findById(tenant._id).lean();
    expect(updated.trialEndsAt).toBeNull();
    expect(updated.trialConvertedAt).toBeInstanceOf(Date);
    expect(updated.billing.paymentStatus).toBe("paid");
  }, 30000);
});
