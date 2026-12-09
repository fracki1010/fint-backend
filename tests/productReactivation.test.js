/**
 * @fileoverview A deactivated product must not block creating a new product with the same name.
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

let mongoServer;
let app;
let token;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; wait so the writes below do not time out.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "Reactivation Store", plan: "app_base" });
  const admin = await User.create({
    tenant: tenant._id,
    fullName: "Admin Productos",
    email: "admin-products@test.local",
    passwordHash: "not-used-in-tests",
    role: "admin",
  });
  token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

const createProduct = (body) =>
  request(app).post("/api/products").set("Authorization", `Bearer ${token}`).send(body);

const deleteProduct = (id) =>
  request(app).delete(`/api/products/${id}`).set("Authorization", `Bearer ${token}`);

describe("recreating a deactivated product", () => {
  it("allows the same name when no SKU or barcode is given", async () => {
    const first = await createProduct({ name: "Arroz Gallo", price: 100 });
    expect(first.status).toBe(201);

    const removed = await deleteProduct(first.body._id);
    expect(removed.status).toBe(200);

    const again = await createProduct({ name: "Arroz Gallo", price: 120 });
    expect(again.status).toBe(201);
  });

  it("allows the same name with the SKU the form suggests for it", async () => {
    const first = await createProduct({ name: "Fideos Matarazzo", price: 80, sku: "GEN-FM" });
    expect(first.status).toBe(201);

    await deleteProduct(first.body._id);

    const again = await createProduct({ name: "Fideos Matarazzo", price: 90, sku: "GEN-FM" });
    expect(again.status).toBe(201);
  });
});
