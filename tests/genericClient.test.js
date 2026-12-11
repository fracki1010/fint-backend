/**
 * @fileoverview Every company has exactly one active "Consumidor Final" client, created on demand and idempotently.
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
const Client = require("../src/models/client.model");
const { ensureGenericClient } = require("../src/services/genericClientService");

let mongoServer;
let app;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

describe("Consumidor Final per company", () => {
  it("is created once and reused on later calls", async () => {
    const tenant = await Tenant.create({ name: "Empresa nueva", plan: "app_base" });
    const first = await ensureGenericClient(tenant._id);
    const second = await ensureGenericClient(tenant._id);

    expect(String(second._id)).toBe(String(first._id));
    expect(first.name).toBe("Consumidor Final");
    expect(await Client.countDocuments({ tenant: tenant._id, name: "Consumidor Final" })).toBe(1);
  });

  it("is the same client the sales screens get from GET /clients/generic", async () => {
    const tenant = await Tenant.create({ name: "Empresa con endpoint", plan: "app_base" });
    const admin = await User.create({ tenant: tenant._id, fullName: "Admin Genérico", email: "admin-generico@test.local", passwordHash: "not-used", role: "admin" });
    const token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    const ensured = await ensureGenericClient(tenant._id);

    const res = await request(app)
      .get("/api/clients/generic")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", "10.14.0.1");

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.client._id).toBe(String(ensured._id));
  });

  it("does not mix companies: each tenant gets its own", async () => {
    const a = await Tenant.create({ name: "A", plan: "app_base" });
    const b = await Tenant.create({ name: "B", plan: "app_base" });
    const ca = await ensureGenericClient(a._id);
    const cb = await ensureGenericClient(b._id);

    expect(String(ca._id)).not.toBe(String(cb._id));
    expect(String(ca.tenant)).toBe(String(a._id));
    expect(String(cb.tenant)).toBe(String(b._id));
  });
});
