/**
 * @fileoverview The owner sees one product's stock in every place of the tenant,
 * with the central deposit first. Sucursal users cannot read it.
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

describe("product stock by place (owner)", () => {
  let adminToken;
  let sucursalToken;
  let productId;
  let emptySucursalId;
  let ip = 0;
  const nextIp = () => `10.5.0.${++ip}`;

  beforeAll(async () => {
    await Product.init().catch(() => {});
    const tenant = await Tenant.create({ name: "Places Store", plan: "app_base", complements: [] });
    const tenantId = tenant._id;

    const deposit = await Location.create({ tenant: tenantId, name: "Deposito central", kind: "deposito" });
    const sucursalB = await Location.create({ tenant: tenantId, name: "Sucursal B", kind: "sucursal" });
    const sucursalA = await Location.create({ tenant: tenantId, name: "Sucursal A", kind: "sucursal" });
    const emptySucursal = await Location.create({ tenant: tenantId, name: "Sucursal vacia", kind: "sucursal" });
    emptySucursalId = String(emptySucursal._id);

    const admin = await User.create({
      tenant: tenantId,
      fullName: "Dueño Places",
      email: "dueno-places@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    const seller = await User.create({
      tenant: tenantId,
      fullName: "Vendedor Places",
      email: "vendedor-places@test.local",
      passwordHash: "not-used",
      role: "sucursal",
      location: sucursalA._id,
    });
    adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    sucursalToken = jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

    const product = await Product.create({
      tenant: tenantId,
      name: "Producto Places",
      sku: "PLACES-1",
      stock: 22,
      price: 58500,
      costPrice: 40000,
      unitOfMeasure: "kg",
      presentations: [{ name: "BOLSA 20 kg", equivalentQty: 20, price: 58500, cost: 40000, sku: "PLACES-B" }],
    });
    productId = String(product._id);
    await LocationStock.create({ tenant: tenantId, location: deposit._id, product: product._id, stock: 10 });
    await LocationStock.create({ tenant: tenantId, location: sucursalA._id, product: product._id, stock: 12 });
    await LocationStock.create({ tenant: tenantId, location: sucursalB._id, product: product._id, stock: 0 });
  });

  it("returns every place with its stock, the deposit first and sucursales by name", async () => {
    const res = await request(app)
      .get(`/api/products/${productId}/locations`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp());

    expect(res.status).toBe(200);
    expect(res.body.tenantStock).toBe(22);
    expect(res.body.unitOfMeasure).toBe("kg");
    expect(res.body.places.map((p) => [p.name, p.stock])).toEqual([
      ["Deposito central", 10],
      ["Sucursal A", 12],
      ["Sucursal B", 0],
      ["Sucursal vacia", 0],
    ]);
    expect(res.body.places[0].kind).toBe("deposito");
    expect(res.body.presentations).toEqual([
      expect.objectContaining({ name: "BOLSA 20 kg", equivalentQty: 20 }),
    ]);
  });

  it("includes a sucursal that has never held this product, with zero stock", async () => {
    const res = await request(app)
      .get(`/api/products/${productId}/locations`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp());

    const empty = res.body.places.find((p) => p.locationId === emptySucursalId);
    expect(empty).toEqual(expect.objectContaining({ stock: 0 }));
  });

  it("refuses a sucursal user", async () => {
    const res = await request(app)
      .get(`/api/products/${productId}/locations`)
      .set("Authorization", `Bearer ${sucursalToken}`)
      .set("X-Forwarded-For", nextIp());

    expect(res.status).toBe(403);
  });

  it("returns 404 for a product that is not in the tenant", async () => {
    const res = await request(app)
      .get(`/api/products/${new mongoose.Types.ObjectId()}/locations`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", nextIp());

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("PRODUCT_NOT_FOUND");
  });
});
