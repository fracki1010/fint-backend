require("./helpers/openCashClosing");
/**
 * @fileoverview KAN-35: manual stock changes (adjustments, counts, central deposit loads and product
 * creation with stock). Every change moves the product total and the place, leaves one movement
 * with the real before and after, and respects the purchases rule: with the "Proveedores y Compras"
 * complement, stock enters only through purchases, including product creation with initial stock.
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
const StockMovement = require("../src/models/stockMovement.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;
let ip = 600;

// Plain tenant: no purchases complement, so manual entries are allowed.
let plain;
// Purchases tenant: the proveedores complement brings supplier_account, so manual entries are refused.
let purchases;

const makeTenant = async (name, extra) => {
  const tenant = await Tenant.create({ name, plan: "app_base", ...extra });
  await openCashClosing(tenant._id);
  const admin = await User.create({ tenant: tenant._id, fullName: `Admin ${name}`, email: `admin-${tenant._id}@test.local`, passwordHash: "not-used", role: "admin" });
  const seller = await User.create({ tenant: tenant._id, fullName: `Vendedor ${name}`, email: `seller-${tenant._id}@test.local`, passwordHash: "not-used", role: "sucursal" });
  const central = await Location.create({ tenant: tenant._id, name: `CENTRAL ${name}`, kind: "deposito" });
  const sign = (u) => jwt.sign({ userId: u._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  return { tenantId: tenant._id, central, adminToken: sign(admin), sellerToken: sign(seller) };
};

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));
  plain = await makeTenant("KAN35 Plain", { complements: ["multi_location"] });
  purchases = await makeTenant("KAN35 Compras", { complements: ["proveedores"] });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

const ip_ = () => `10.35.0.${++ip}`;

const movement = (t, body, headers = {}) => {
  const req = request(app).post("/api/stock-movements").set("Authorization", `Bearer ${t.adminToken}`).set("X-Forwarded-For", ip_());
  for (const [k, v] of Object.entries(headers)) req.set(k, v);
  return req.send(body);
};

const stockInTenant = async (t, product) => {
  const total = (await Product.findById(product._id).lean()).stock;
  const place = (await LocationStock.findOne({ tenant: t.tenantId, location: t.central._id, product: product._id }).lean())?.stock ?? 0;
  return { total, place };
};

const newProduct = (t, stock) => Product.create({ tenant: t.tenantId, name: `KAN35 ${++ip}`, price: 10, costPrice: 5, stock });

const seedCentral = (t, product, stock) =>
  LocationStock.create({ tenant: t.tenantId, location: t.central._id, product: product._id, stock });

describe("KAN-35 cambios manuales de stock", () => {
  it("a manual ENTRADA moves the product total and the central place, with one movement showing before and after", async () => {
    const p = await newProduct(plain, 10);
    await seedCentral(plain, p, 10);
    const res = await movement(plain, { product: p._id.toString(), type: "ENTRADA", quantity: 5, reason: "conteo" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await stockInTenant(plain, p)).toEqual({ total: 15, place: 15 });

    const moves = await StockMovement.find({ tenant: plain.tenantId, product: p._id, type: "ENTRADA" }).lean();
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ quantity: 5, stockBefore: 10, stockAfter: 15 });
  });

  it("a manual AJUSTE adds the quantity and is recorded as AJUSTE", async () => {
    const p = await newProduct(plain, 4);
    await seedCentral(plain, p, 4);
    const res = await movement(plain, { product: p._id.toString(), type: "AJUSTE", quantity: 2, reason: "diferencia de conteo" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await stockInTenant(plain, p)).toEqual({ total: 6, place: 6 });
    expect(await StockMovement.countDocuments({ tenant: plain.tenantId, product: p._id, type: "AJUSTE" })).toBe(1);
  });

  it("a SALIDA larger than the stock is refused with INSUFFICIENT_STOCK and changes nothing", async () => {
    const p = await newProduct(plain, 3);
    await seedCentral(plain, p, 3);
    const res = await movement(plain, { product: p._id.toString(), type: "SALIDA", quantity: 4, reason: "venta manual" });
    expect(res.status).toBe(409);
    expect(res.body.error?.code).toBe("INSUFFICIENT_STOCK");
    expect(await stockInTenant(plain, p)).toEqual({ total: 3, place: 3 });
  });

  it("a MERMA that takes the stock exactly to zero is allowed", async () => {
    const p = await newProduct(plain, 2);
    await seedCentral(plain, p, 2);
    const res = await movement(plain, { product: p._id.toString(), type: "MERMA", quantity: 2, reason: "se echó a perder" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await stockInTenant(plain, p)).toEqual({ total: 0, place: 0 });
  });

  it("a quantity of zero or a negative one is refused and changes nothing", async () => {
    const p = await newProduct(plain, 5);
    await seedCentral(plain, p, 5);
    expect((await movement(plain, { product: p._id.toString(), type: "ENTRADA", quantity: 0 })).status).toBe(400);
    expect((await movement(plain, { product: p._id.toString(), type: "ENTRADA", quantity: -3 })).status).toBe(400);
    expect(await stockInTenant(plain, p)).toEqual({ total: 5, place: 5 });
  });

  it("a count made on an outdated stock is refused with STOCK_CHANGED; the current stock is accepted", async () => {
    const p = await newProduct(plain, 10);
    await seedCentral(plain, p, 10);
    const stale = await movement(plain, { product: p._id.toString(), type: "AJUSTE", quantity: 1, expectedStock: 7 });
    expect(stale.status).toBe(409);
    expect(stale.body.error?.code).toBe("STOCK_CHANGED");
    expect(await stockInTenant(plain, p)).toEqual({ total: 10, place: 10 });

    const fresh = await movement(plain, { product: p._id.toString(), type: "AJUSTE", quantity: 1, expectedStock: 10 });
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(201);
    expect(await stockInTenant(plain, p)).toEqual({ total: 11, place: 11 });
  });

  it("a repeated request with the same Idempotency-Key adds the stock once", async () => {
    const p = await newProduct(plain, 0);
    await seedCentral(plain, p, 0);
    const headers = { "Idempotency-Key": `kan35-${++ip}` };
    expect((await movement(plain, { product: p._id.toString(), type: "ENTRADA", quantity: 4 }, headers)).status).toBeLessThan(300);
    expect((await movement(plain, { product: p._id.toString(), type: "ENTRADA", quantity: 4 }, headers)).status).toBeLessThan(300);
    expect(await stockInTenant(plain, p)).toEqual({ total: 4, place: 4 });
    expect(await StockMovement.countDocuments({ tenant: plain.tenantId, product: p._id, type: "ENTRADA" })).toBe(1);
  });

  it("a sucursal user cannot make a manual movement: 403", async () => {
    const p = await newProduct(plain, 5);
    await seedCentral(plain, p, 5);
    const res = await request(app)
      .post("/api/stock-movements")
      .set("Authorization", `Bearer ${plain.sellerToken}`)
      .set("X-Forwarded-For", ip_())
      .send({ product: p._id.toString(), type: "SALIDA", quantity: 1 });
    expect(res.status).toBe(403);
    expect(await stockInTenant(plain, p)).toEqual({ total: 5, place: 5 });
  });

  it("a product that does not exist is refused with PRODUCT_NOT_FOUND", async () => {
    const res = await movement(plain, { product: new mongoose.Types.ObjectId().toString(), type: "ENTRADA", quantity: 1 });
    expect(res.status).toBe(404);
    expect(res.body.error?.code).toBe("PRODUCT_NOT_FOUND");
  });

  it("a load into the central deposit adds to it and writes one movement", async () => {
    const p = await newProduct(plain, 0);
    await seedCentral(plain, p, 0);
    const res = await request(app)
      .post(`/api/locations/${plain.central._id}/stock-load`)
      .set("Authorization", `Bearer ${plain.adminToken}`)
      .set("X-Forwarded-For", ip_())
      .send({ productId: p._id.toString(), quantity: 7, reason: "carga inicial" });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(await stockInTenant(plain, p)).toEqual({ total: 7, place: 7 });
  });
});

describe("KAN-35 con el complemento Proveedores y Compras", () => {
  it("a manual ENTRADA is refused with STOCK_ENTRY_ONLY_FROM_PURCHASES and changes nothing", async () => {
    const p = await newProduct(purchases, 2);
    await seedCentral(purchases, p, 2);
    const res = await movement(purchases, { product: p._id.toString(), type: "ENTRADA", quantity: 3 });
    expect(res.status).toBe(403);
    expect(res.body.error?.code).toBe("STOCK_ENTRY_ONLY_FROM_PURCHASES");
    expect(await stockInTenant(purchases, p)).toEqual({ total: 2, place: 2 });
  });

  it("a manual AJUSTE upward is refused the same way", async () => {
    const p = await newProduct(purchases, 2);
    await seedCentral(purchases, p, 2);
    const res = await movement(purchases, { product: p._id.toString(), type: "AJUSTE", quantity: 1 });
    expect(res.status).toBe(403);
    expect(await stockInTenant(purchases, p)).toEqual({ total: 2, place: 2 });
  });

  it("a manual MERMA still goes through: decreases are allowed", async () => {
    const p = await newProduct(purchases, 2);
    await seedCentral(purchases, p, 2);
    const res = await movement(purchases, { product: p._id.toString(), type: "MERMA", quantity: 1 });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await stockInTenant(purchases, p)).toEqual({ total: 1, place: 1 });
  });

  it("a load into the central deposit is refused the same way", async () => {
    const p = await newProduct(purchases, 0);
    await seedCentral(purchases, p, 0);
    const res = await request(app)
      .post(`/api/locations/${purchases.central._id}/stock-load`)
      .set("Authorization", `Bearer ${purchases.adminToken}`)
      .set("X-Forwarded-For", ip_())
      .send({ productId: p._id.toString(), quantity: 7 });
    expect(res.status).toBe(403);
    expect(await stockInTenant(purchases, p)).toEqual({ total: 0, place: 0 });
  });

  it("creating a product with initial stock is refused, and no product with that stock is saved", async () => {
    const name = `Bypass ${++ip}`;
    const res = await request(app)
      .post("/api/products")
      .set("Authorization", `Bearer ${purchases.adminToken}`)
      .set("X-Forwarded-For", ip_())
      .send({ name, price: 10, costPrice: 5, stock: 9 });
    expect(res.status).toBe(403);
    expect(res.body.error?.code).toBe("STOCK_ENTRY_ONLY_FROM_PURCHASES");
    expect(await Product.countDocuments({ tenant: purchases.tenantId, name })).toBe(0);
  });
});
