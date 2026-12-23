/**
 * @fileoverview The product list gives the admin the tenant total (`stock`) and the central deposit
 * (`centralStock`) side by side. Sucursal users get no central field.
 */
const mongoose = require("mongoose");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const { openCashClosing } = require("./helpers/openCashClosing");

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
let tenantId;
let adminToken;
let sucursalToken;
let central;
let branch;
let product;
let ip = 900;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "Central Stock", plan: "app_base", complements: ["multi_location"] });
  tenantId = tenant._id;
  await openCashClosing(tenantId);

  central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
  branch = await Location.create({ tenant: tenantId, name: "NORTE", kind: "sucursal" });
  const admin = await User.create({ tenant: tenantId, fullName: "Dueño Central", email: "dueno-central@test.local", passwordHash: "not-used", role: "admin" });
  const seller = await User.create({ tenant: tenantId, fullName: "Vendedora Norte", email: "vend-central@test.local", passwordHash: "not-used", role: "sucursal", location: branch._id });
  adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  sucursalToken = jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

  product = await Product.create({ tenant: tenantId, name: `Lapicera ${++ip}`, price: 10, costPrice: 5, stock: 46 });
  await LocationStock.create([
    { tenant: tenantId, location: central._id, product: product._id, stock: 45 },
    { tenant: tenantId, location: branch._id, product: product._id, stock: 1 },
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

describe("product list: total and central deposit", () => {
  it("the admin gets the tenant total and the central deposit side by side", async () => {
    const res = await request(app)
      .get("/api/products")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", `10.90.0.${++ip}`);

    expect(res.status).toBe(200);
    const row = res.body.find((p) => p._id === product._id.toString());
    expect(row.stock).toBe(46);
    expect(row.centralStock).toBe(45);
  });

  it("the paged list carries the same central field", async () => {
    const res = await request(app)
      .get("/api/products?page=1&limit=50")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", `10.90.1.${++ip}`);

    expect(res.status).toBe(200);
    const row = res.body.products.find((p) => p._id === product._id.toString());
    expect(row.centralStock).toBe(45);
  });

  it("the product detail carries the central field too", async () => {
    const res = await request(app)
      .get(`/api/products/${product._id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", `10.90.3.${++ip}`);

    expect(res.status).toBe(200);
    expect(res.body.product.stock).toBe(46);
    expect(res.body.product.centralStock).toBe(45);
  });

  it("a sucursal user gets no central field", async () => {
    const res = await request(app)
      .get("/api/products")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", `10.90.2.${++ip}`);

    expect(res.status).toBe(200);
    const row = res.body.find((p) => p._id === product._id.toString());
    expect(row).not.toHaveProperty("centralStock");
  });
});
