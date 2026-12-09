/**
 * @fileoverview Creating or renaming a product to a name the tenant already uses answers 409
 * PRODUCT_DUPLICATE with a clear message, instead of a generic 500. Real replica set, real app.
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

const { createApp } = require("../../src/app");
const Tenant = require("../../src/models/tenant.model");
const User = require("../../src/models/user.model");
const { Product } = require("../../src/models/product.model");

let replSet;
let app;
let adminToken;
let tenantId;
let ip = 0;
const nextIp = () => `10.5.0.${++ip}`;

describe("product duplicate name", () => {
  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replSet.getUri());
    await Product.init().catch(() => {});
    app = createApp({ allowedOrigins: ["http://localhost:5173"] });

    const tenant = await Tenant.create({ name: "Dup Store", plan: "app_base", complements: [] });
    tenantId = tenant._id;
    const admin = await User.create({ tenant: tenantId, fullName: "Dueño Dup", email: "dueno-dup@test.local", passwordHash: "x", role: "admin" });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (replSet) await replSet.stop();
  });

  beforeEach(async () => {
    await Product.deleteMany({});
  });

  const post = (body) =>
    request(app)
      .post("/api/products")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp())
      .send(body);

  const put = (id, body) =>
    request(app)
      .put(`/api/products/${id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp())
      .send(body);

  it("creating a second product with the same name answers 409 (pre-insert check)", async () => {
    const first = await post({ name: "Barrita integra amarilla", price: 100, costPrice: 50, stock: 1 });
    expect([200, 201]).toContain(first.status);

    const second = await post({ name: "Barrita integra amarilla", price: 100, costPrice: 50, stock: 1 });
    expect(second.status).toBe(409);
    expect(second.body.error?.code ?? second.body.code).toBe("PRODUCT_ALREADY_EXISTS");
    expect(await Product.countDocuments({ tenant: tenantId })).toBe(1);
  });

  it("renaming a product to a name another product uses answers 409 (pre-update check)", async () => {
    await post({ name: "Lapicera azul", price: 100, costPrice: 50, stock: 1 });
    const other = await post({ name: "Lapicera roja", price: 100, costPrice: 50, stock: 1 });
    const id = other.body._id;

    const res = await put(id, { name: "Lapicera azul" });
    expect(res.status).toBe(409);
    expect(res.body.error?.code ?? res.body.code).toBe("PRODUCT_ALREADY_EXISTS");
    expect((await Product.findById(id).lean()).name).toBe("Lapicera roja");
  });
});
