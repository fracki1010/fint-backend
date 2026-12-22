/**
 * @fileoverview KAN-39: no stock change happens without a movement. A CSV import that changes the stock
 * of a product records the difference (AJUSTE up, SALIDA down) and moves the central deposit with it.
 * Deactivating a product records one SALIDA per place that held stock, so the place history adds up.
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
let ip = 390;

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

const makeTenant = async (name, extra) => {
  const tenant = await Tenant.create({ name, plan: "app_base", ...extra });
  await openCashClosing(tenant._id);
  const admin = await User.create({ tenant: tenant._id, fullName: `Admin ${name}`, email: `admin-${tenant._id}@test.local`, passwordHash: "not-used", role: "admin" });
  const central = await Location.create({ tenant: tenant._id, name: `CENTRAL ${name}`, kind: "deposito" });
  const token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  return { tenantId: tenant._id, central, token };
};

const importRows = (t, rows) =>
  request(app)
    .post("/api/products/import")
    .set("Authorization", `Bearer ${t.token}`)
    .set("X-Forwarded-For", `10.39.0.${++ip}`)
    .send({ products: rows });

const remove = (t, id) =>
  request(app)
    .delete(`/api/products/${id}`)
    .set("Authorization", `Bearer ${t.token}`)
    .set("X-Forwarded-For", `10.39.0.${++ip}`);

// Stock that came in through a purchase: the product, its central deposit and one ENTRADA.
const seedProduct = async (t, name, stock) => {
  const product = await Product.create({ tenant: t.tenantId, name, price: 10, costPrice: 5, stock });
  await LocationStock.create({ tenant: t.tenantId, location: t.central._id, product: product._id, stock });
  if (stock > 0) {
    await StockMovement.create({ tenant: t.tenantId, product: product._id, type: "ENTRADA", quantity: stock, stockBefore: 0, stockAfter: stock, reason: "Compra", source: "Sistema" });
  }
  return product;
};

const centralStock = async (t, product) =>
  (await LocationStock.findOne({ tenant: t.tenantId, location: t.central._id, product: product._id }).lean())?.stock ?? 0;

// Net movement of a product: entries minus exits, which must rebuild the stock on hand.
const netMovements = async (t, product) => {
  const moves = await StockMovement.find({ tenant: t.tenantId, product: product._id }).lean();
  return moves.reduce((acc, m) => {
    if (m.type === "ENTRADA" || m.type === "AJUSTE") return acc + m.quantity;
    if (m.type === "SALIDA" || m.type === "MERMA") return acc - m.quantity;
    return acc;
  }, 0);
};

describe("KAN-39 importación CSV: cada cambio de stock deja movimiento", () => {
  let t;
  beforeAll(async () => {
    t = await makeTenant("KAN39 Importación", { complements: ["multi_location"] });
  });

  it("importing the same stock does not record a movement", async () => {
    const product = await seedProduct(t, `Sin cambio ${++ip}`, 10);
    const before = await StockMovement.countDocuments({ tenant: t.tenantId, product: product._id });
    const res = await importRows(t, [{ name: product.name, stock_actual: "10" }]);
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);
    expect(await StockMovement.countDocuments({ tenant: t.tenantId, product: product._id })).toBe(before);
  });

  it("importing a lower stock records a SALIDA for the difference and lowers the central deposit", async () => {
    const product = await seedProduct(t, `Baja import ${++ip}`, 15);
    const res = await importRows(t, [{ name: product.name, stock_actual: "10" }]);
    expect(res.status).toBe(200);
    expect((await Product.findById(product._id).lean()).stock).toBe(10);
    const move = await StockMovement.findOne({ tenant: t.tenantId, product: product._id, type: "SALIDA" }).lean();
    expect(move.type).toBe("SALIDA");
    expect(move.quantity).toBe(5);
    expect(move.stockBefore).toBe(15);
    expect(move.stockAfter).toBe(10);
    expect(await centralStock(t, product)).toBe(10);
  });

  it("importing a higher stock records an AJUSTE for the difference and raises the central deposit", async () => {
    const product = await seedProduct(t, `Suba import ${++ip}`, 10);
    const res = await importRows(t, [{ name: product.name, stock_actual: "15" }]);
    expect(res.status).toBe(200);
    const move = await StockMovement.findOne({ tenant: t.tenantId, product: product._id, type: "AJUSTE" }).lean();
    expect(move.type).toBe("AJUSTE");
    expect(move.quantity).toBe(5);
    expect(move.stockBefore).toBe(10);
    expect(move.stockAfter).toBe(15);
    expect(await centralStock(t, product)).toBe(15);
  });

  it("two rows of the same product in one file update one product, without summing or duplicating", async () => {
    const product = await seedProduct(t, `Doble fila ${++ip}`, 10);
    const res = await importRows(t, [
      { name: product.name, stock_actual: "12" },
      { name: product.name, stock_actual: "12" },
    ]);
    expect(res.status).toBe(200);
    expect(await Product.countDocuments({ tenant: t.tenantId, name: product.name })).toBe(1);
    expect((await Product.findById(product._id).lean()).stock).toBe(12);
    expect(await netMovements(t, product)).toBe(12);
  });
});

describe("KAN-39 importación CSV en un tenant con Proveedores y Compras", () => {
  it("a stock increase is refused with the purchases rule and nothing changes", async () => {
    const t = await makeTenant("KAN39 Compras", { legacyFeatures: true, complements: [] });
    const product = await seedProduct(t, `Compras import ${++ip}`, 10);
    const before = await StockMovement.countDocuments({ tenant: t.tenantId, product: product._id });
    const res = await importRows(t, [{ name: product.name, stock_actual: "20" }]);
    expect(res.status).toBe(200);
    expect(res.body.errors.length).toBe(1);
    expect((await Product.findById(product._id).lean()).stock).toBe(10);
    expect(await StockMovement.countDocuments({ tenant: t.tenantId, product: product._id })).toBe(before);
  });
});

describe("KAN-39 baja de producto", () => {
  let t;
  beforeAll(async () => {
    t = await makeTenant("KAN39 Baja", { complements: ["multi_location"] });
  });

  it("deactivating records one SALIDA per place that held stock, with the place it left from", async () => {
    const branch = await Location.create({ tenant: t.tenantId, name: `AVEIRO ${++ip}`, kind: "sucursal" });
    const product = await seedProduct(t, `Baja por lugar ${++ip}`, 7);
    await LocationStock.create({ tenant: t.tenantId, location: branch._id, product: product._id, stock: 5 });
    await Product.updateOne({ _id: product._id }, { stock: 12 });
    await StockMovement.create({ tenant: t.tenantId, product: product._id, type: "ENTRADA", quantity: 5, stockBefore: 7, stockAfter: 12, reason: "Compra", source: "Sistema" });

    const res = await remove(t, product._id);
    expect(res.status).toBe(200);

    const moves = await StockMovement.find({ tenant: t.tenantId, product: product._id, type: "SALIDA" }).lean();
    expect(moves).toHaveLength(2);
    const fromCentral = moves.find((m) => String(m.fromLocation) === String(t.central._id));
    const fromBranch = moves.find((m) => String(m.fromLocation) === String(branch._id));
    expect(fromCentral.quantity).toBe(7);
    expect(fromBranch.quantity).toBe(5);
    expect(await netMovements(t, product)).toBe(0);
  });

  it("a product re-created with the same name starts from its own stock, not from the deactivated one", async () => {
    const name = `Recreado ${++ip}`;
    const old = await seedProduct(t, name, 4);
    expect((await remove(t, old._id)).status).toBe(200);

    const res = await importRows(t, [{ name, stock_actual: "6" }]);
    expect(res.status).toBe(200);
    expect(res.body.created).toBe(1);
    const fresh = await Product.findOne({ tenant: t.tenantId, name, isActive: { $ne: false } }).lean();
    expect(fresh.stock).toBe(6);
    expect(String(fresh._id)).not.toBe(String(old._id));
    expect(await centralStock(t, fresh)).toBe(6);
    expect(await netMovements(t, fresh)).toBe(6);
    expect(await netMovements(t, old)).toBe(0);
  });
});

describe("KAN-39 celdas de stock_actual vacías o inválidas", () => {
  let t;
  beforeAll(async () => {
    t = await makeTenant("KAN39 Celdas", { complements: ["multi_location"] });
  });

  it("a missing stock_actual column leaves the stock and its movements untouched", async () => {
    const product = await seedProduct(t, `Sin columna ${++ip}`, 10);
    const before = await StockMovement.countDocuments({ tenant: t.tenantId, product: product._id });
    const res = await importRows(t, [{ name: product.name, precio_base: "99" }]);
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);
    const stored = await Product.findById(product._id).lean();
    expect(stored.stock).toBe(10);
    expect(stored.price).toBe(99);
    expect(await StockMovement.countDocuments({ tenant: t.tenantId, product: product._id })).toBe(before);
    expect(await centralStock(t, product)).toBe(10);
  });

  it("a blank stock_actual cell leaves the stock untouched", async () => {
    const product = await seedProduct(t, `Celda vacía ${++ip}`, 10);
    const before = await StockMovement.countDocuments({ tenant: t.tenantId, product: product._id });
    const res = await importRows(t, [{ name: product.name, stock_actual: "   " }]);
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(1);
    expect((await Product.findById(product._id).lean()).stock).toBe(10);
    expect(await StockMovement.countDocuments({ tenant: t.tenantId, product: product._id })).toBe(before);
  });

  it("an explicit 0 lowers the stock to zero with a SALIDA for the whole amount", async () => {
    const product = await seedProduct(t, `Cero explícito ${++ip}`, 10);
    const res = await importRows(t, [{ name: product.name, stock_actual: "0" }]);
    expect(res.status).toBe(200);
    expect((await Product.findById(product._id).lean()).stock).toBe(0);
    const move = await StockMovement.findOne({ tenant: t.tenantId, product: product._id, type: "SALIDA" }).lean();
    expect(move.quantity).toBe(10);
    expect(await centralStock(t, product)).toBe(0);
  });

  it("a non-numeric stock_actual rejects that row and changes nothing", async () => {
    const product = await seedProduct(t, `Texto inválido ${++ip}`, 10);
    const before = await StockMovement.countDocuments({ tenant: t.tenantId, product: product._id });
    const res = await importRows(t, [{ name: product.name, stock_actual: "abc" }]);
    expect(res.status).toBe(200);
    expect(res.body.updated).toBe(0);
    expect(res.body.errors).toHaveLength(1);
    expect((await Product.findById(product._id).lean()).stock).toBe(10);
    expect(await StockMovement.countDocuments({ tenant: t.tenantId, product: product._id })).toBe(before);
  });

  it("a new product without stock_actual is created at zero with no movement", async () => {
    const name = `Nuevo sin stock ${++ip}`;
    const res = await importRows(t, [{ name, precio_base: "5" }]);
    expect(res.status).toBe(200);
    expect(res.body.created).toBe(1);
    const fresh = await Product.findOne({ tenant: t.tenantId, name }).lean();
    expect(fresh.stock).toBe(0);
    expect(await StockMovement.countDocuments({ tenant: t.tenantId, product: fresh._id })).toBe(0);
  });
});
