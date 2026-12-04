/**
 * @fileoverview The product lookup used by the sales screens follows the same rules as the product list:
 * a sucursal sees its place stock and never the cost; admin sees the tenant total and the cost.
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
const { Product } = require("../src/models/product.model");
const LocationStock = require("../src/models/locationStock.model");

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

describe("product lookup for sales screens", () => {
  let sucursalToken;
  let adminToken;
  let ip = 0;
  const nextIp = () => `10.4.0.${++ip}`;

  beforeAll(async () => {
    await Product.init().catch(() => {});
    const tenant = await Tenant.create({ name: "Lookup Store", plan: "app_base", complements: [] });
    const tenantId = tenant._id;

    const deposit = await Location.create({ tenant: tenantId, name: "Deposito", kind: "deposito" });
    const place = await Location.create({ tenant: tenantId, name: "Sucursal Lookup", kind: "sucursal" });
    const seller = await User.create({
      tenant: tenantId,
      fullName: "Vendedor Lookup",
      email: "vendedor-lookup@test.local",
      passwordHash: "not-used",
      role: "sucursal",
      location: place._id,
    });
    const admin = await User.create({
      tenant: tenantId,
      fullName: "Dueño Lookup",
      email: "dueno-lookup@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    sucursalToken = jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

    // Tenant total 22: 10 in the deposit, 12 in the sucursal. A bag is 20 units.
    const product = await Product.create({
      tenant: tenantId,
      name: "Kene-L",
      sku: "LOOKUPKENE",
      stock: 22,
      price: 58500,
      costPrice: 40000,
      presentations: [{ name: "BOLSA", equivalentQty: 20, price: 58500, cost: 40000, sku: "LOOKUPKENE-B" }],
    });
    await LocationStock.create({ tenant: tenantId, location: deposit._id, product: product._id, stock: 10 });
    await LocationStock.create({ tenant: tenantId, location: place._id, product: product._id, stock: 12 });
  });

  it("sucursal gets its place stock, not the tenant total", async () => {
    const res = await request(app)
      .get("/api/products/lookup/LOOKUPKENE")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", nextIp());

    expect(res.status).toBe(200);
    expect(res.body.products[0].stock).toBe(12);
  });

  it("sucursal never receives the cost, neither on the product nor on its presentations", async () => {
    const res = await request(app)
      .get("/api/products/lookup/LOOKUPKENE")
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", nextIp());

    const [product] = res.body.products;
    expect(product).not.toHaveProperty("costPrice");
    expect(product).not.toHaveProperty("cost");
    expect(product.presentations[0]).not.toHaveProperty("cost");
    expect(product.presentations[0].price).toBe(58500);
  });

  it("admin keeps the tenant stock and the cost", async () => {
    const res = await request(app)
      .get("/api/products/lookup/LOOKUPKENE")
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp());

    expect(res.status).toBe(200);
    expect(res.body.products[0].stock).toBe(22);
    expect(res.body.products[0].costPrice).toBe(40000);
  });
});
