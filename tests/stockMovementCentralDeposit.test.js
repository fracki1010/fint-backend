const { openCashClosing } = require("./helpers/openCashClosing");
/**
 * @fileoverview Stock that enters through an admin movement lands in the central deposit.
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
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

describe("stock movements land in the central deposit", () => {
  let tenantId;
  let adminToken;

  beforeAll(async () => {
    const tenant = await Tenant.create({ name: "Movement Store", plan: "app_base", complements: [] });
    tenantId = tenant._id;
    await openCashClosing(tenantId);
    const admin = await User.create({
      tenant: tenantId,
      fullName: "Dueño Movimientos",
      email: "dueno-movimientos@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  });

  it("an ENTRADA adds the quantity to the central deposit", async () => {
    const product = await Product.create({ tenant: tenantId, name: "Azúcar", price: 10, stock: 0 });

    const res = await request(app)
      .post("/api/stock-movements")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.8.0.1")
      .send({ product: product._id, type: "ENTRADA", quantity: 7, reason: "Compra" });

    expect([200, 201]).toContain(res.status);
    const deposit = await Location.findOne({ tenant: tenantId, kind: "deposito" }).lean();
    const row = await LocationStock.findOne({ tenant: tenantId, location: deposit._id, product: product._id }).lean();
    expect(row.stock).toBe(7);
    const updated = await Product.findById(product._id).lean();
    expect(updated.stock).toBe(7);
  });

  it("a MERMA takes the quantity out of the central deposit too", async () => {
    const product = await Product.create({ tenant: tenantId, name: "Harina", price: 10, stock: 0 });
    await request(app)
      .post("/api/stock-movements")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.8.0.2")
      .send({ product: product._id, type: "ENTRADA", quantity: 40, reason: "Compra" });

    const res = await request(app)
      .post("/api/stock-movements")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.8.0.3")
      .send({ product: product._id, type: "MERMA", quantity: 20, reason: "Se rompió" });

    expect([200, 201]).toContain(res.status);
    const deposit = await Location.findOne({ tenant: tenantId, kind: "deposito" }).lean();
    const row = await LocationStock.findOne({ tenant: tenantId, location: deposit._id, product: product._id }).lean();
    const updated = await Product.findById(product._id).lean();
    expect(updated.stock).toBe(20);
    expect(row.stock).toBe(20);
  });

  it("a MERMA larger than the central deposit is rejected and changes nothing", async () => {
    const product = await Product.create({ tenant: tenantId, name: "Avena", price: 10, stock: 5 });

    const res = await request(app)
      .post("/api/stock-movements")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.8.0.4")
      .send({ product: product._id, type: "MERMA", quantity: 9, reason: "Se rompió" });

    expect(res.status).toBe(409);
    const updated = await Product.findById(product._id).lean();
    expect(updated.stock).toBe(5);
  });
});
