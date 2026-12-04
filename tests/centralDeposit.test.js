/**
 * @fileoverview Every tenant has a central deposit, and every product created is placed in it.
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
const Location = require("../src/models/location.model");
const LocationStock = require("../src/models/locationStock.model");
const { ensureCentralDeposit } = require("../src/services/stockLocationService");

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

describe("central deposit", () => {
  let tenantId;
  let adminToken;

  beforeAll(async () => {
    const tenant = await Tenant.create({ name: "Central Store", plan: "app_base", complements: [] });
    tenantId = tenant._id;
    const admin = await User.create({
      tenant: tenantId,
      fullName: "Dueño Central",
      email: "dueno-central@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  });

  it("creates the central deposit once", async () => {
    const first = await ensureCentralDeposit(tenantId);
    const second = await ensureCentralDeposit(tenantId);
    expect(String(second)).toBe(String(first));
    const deposits = await Location.find({ tenant: tenantId, kind: "deposito" }).lean();
    expect(deposits).toHaveLength(1);
    expect(deposits[0].name).toBe("Depósito central");
  });

  it("places a new product with its initial stock in the central deposit", async () => {
    const res = await request(app)
      .post("/api/products")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.7.0.1")
      .send({ name: "Harina con stock", price: 100, unitOfMeasure: "unidad", stock: 5 });

    expect([200, 201]).toContain(res.status);
    const deposit = await Location.findOne({ tenant: tenantId, kind: "deposito" }).lean();
    const row = await LocationStock.findOne({ tenant: tenantId, location: deposit._id, product: res.body._id }).lean();
    expect(row.stock).toBe(5);
  });

  it("places a new product without stock in the central deposit at zero", async () => {
    const res = await request(app)
      .post("/api/products")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.7.0.2")
      .send({ name: "Lapicera sin stock", price: 50, unitOfMeasure: "unidad" });

    expect([200, 201]).toContain(res.status);
    const deposit = await Location.findOne({ tenant: tenantId, kind: "deposito" }).lean();
    const row = await LocationStock.findOne({ tenant: tenantId, location: deposit._id, product: res.body._id }).lean();
    expect(row).not.toBeNull();
    expect(row.stock).toBe(0);
  });
});
