/**
 * @fileoverview KAN-36: producing a recipe (BOM) consumes every ingredient exactly once per batch,
 * adds the finished product's yield, and writes one audit trail. A refused production changes nothing.
 * Known defects are it.fails: the shortage check does not add up the lines that use the same product
 * (stock can go negative), and production moves stock only in the product total, never in the central
 * deposit or the movement history.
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
const StockMovement = require("../src/models/stockMovement.model");
const BillOfMaterial = require("../src/models/billOfMaterial.model");
const ProductionLog = require("../src/models/productionLog.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;
let tenantId;
let adminToken;
let central;
let flour;
let bread;
let ip = 700;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "KAN-36 Panadería", plan: "app_base", complements: ["multi_location"] });
  tenantId = tenant._id;
  const admin = await User.create({ tenant: tenantId, fullName: "Dueño KAN-36", email: "dueno-kan36@test.local", passwordHash: "not-used", role: "admin" });
  adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([
    Product.deleteMany({ tenant: tenantId }),
    LocationStock.deleteMany({ tenant: tenantId }),
    StockMovement.deleteMany({ tenant: tenantId }),
    BillOfMaterial.deleteMany({ tenant: tenantId }),
    ProductionLog.deleteMany({ tenant: tenantId }),
  ]);
  // Insumos: harina (kg, costo 2) and levadura (costo 5). Producto terminado: pan (yield 10 unidades).
  flour = await Product.create({ tenant: tenantId, name: `Harina ${++ip}`, price: 0, costPrice: 2, stock: 20, unitOfMeasure: "kg" });
  const yeast = await Product.create({ tenant: tenantId, name: `Levadura ${++ip}`, price: 0, costPrice: 5, stock: 10, unitOfMeasure: "g" });
  bread = await Product.create({ tenant: tenantId, name: `Pan ${++ip}`, price: 100, costPrice: 0, stock: 0 });
  await LocationStock.create({ tenant: tenantId, location: central._id, product: flour._id, stock: 20 });
  await LocationStock.create({ tenant: tenantId, location: central._id, product: yeast._id, stock: 10 });
  await LocationStock.create({ tenant: tenantId, location: central._id, product: bread._id, stock: 0 });
});

const makeBom = (ingredients, extra = {}) =>
  BillOfMaterial.create({
    tenant: tenantId,
    name: `Receta ${++ip}`,
    product: bread._id,
    yieldQuantity: 10,
    ingredients,
    isActive: true,
    deletedAt: null,
    ...extra,
  });

const produce = (bomId, body) =>
  request(app)
    .post(`/api/bill-of-materials/${bomId}/produce`)
    .set("Authorization", `Bearer ${adminToken}`)
    .set("X-Forwarded-For", `10.36.0.${++ip}`)
    .send(body);

const totalOf = async (product) => (await Product.findById(product._id).lean()).stock;

describe("KAN-36 producción de recetas", () => {
  it("one batch consumes each ingredient by its quantity and adds the yield to the finished product", async () => {
    const bom = await makeBom([{ product: flour._id, quantity: 1.5 }]);
    const res = await produce(bom._id, { quantity: 1 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await totalOf(flour)).toBe(18.5);
    expect(await totalOf(bread)).toBe(10);
    expect(res.body).toMatchObject({ batchesProduced: 1, unitsProduced: 10 });
  });

  it("several batches multiply the consumption and the yield", async () => {
    const bom = await makeBom([{ product: flour._id, quantity: 2 }]);
    const res = await produce(bom._id, { quantity: 3 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await totalOf(flour)).toBe(14);
    expect(await totalOf(bread)).toBe(30);
  });

  it("writes one SALIDA movement per ingredient with the real before and after", async () => {
    const bom = await makeBom([{ product: flour._id, quantity: 2 }]);
    await produce(bom._id, { quantity: 2 });
    const moves = await StockMovement.find({ tenant: tenantId, product: flour._id, type: "SALIDA" }).lean();
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ quantity: 4, stockBefore: 20, stockAfter: 16 });
  });

  it("records one ProductionLog with the batches, the units and who produced them", async () => {
    const bom = await makeBom([{ product: flour._id, quantity: 1 }]);
    await produce(bom._id, { quantity: 2, notes: "turno mañana" });
    const logs = await ProductionLog.find({ tenant: tenantId, recipe: bom._id }).lean();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ batchesProduced: 2, unitsProduced: 20, notes: "turno mañana" });
  });

  it("the finished product's cost becomes the ingredient cost divided by the yield", async () => {
    // Cost per unit = (3 harina * 2 + 1 levadura * 5) / yield 10 = 1.1
    const yeast = await Product.findOne({ tenant: tenantId, name: /^Levadura/ });
    const bom = await makeBom([
      { product: flour._id, quantity: 3 },
      { product: yeast._id, quantity: 1 },
    ]);
    const res = await produce(bom._id, { quantity: 1 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((await Product.findById(bread._id).lean()).costPrice).toBeCloseTo(1.1, 6);
  });

  it("a recipe without a finished product only consumes its ingredients", async () => {
    const bom = await makeBom([{ product: flour._id, quantity: 1 }], { product: null });
    const res = await produce(bom._id, { quantity: 1 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await totalOf(flour)).toBe(19);
    expect(await totalOf(bread)).toBe(0);
  });

  it("not enough of one ingredient is refused with INSUFFICIENT_STOCK and nothing is consumed", async () => {
    const bom = await makeBom([
      { product: flour._id, quantity: 5 },
      { product: (await Product.findOne({ tenant: tenantId, name: /^Levadura/ }))._id, quantity: 50 },
    ]);
    const res = await produce(bom._id, { quantity: 1 });
    expect(res.status).toBe(422);
    expect(res.body.error?.code).toBe("INSUFFICIENT_STOCK");
    expect(await totalOf(flour)).toBe(20);
    expect(await totalOf(bread)).toBe(0);
    expect(await ProductionLog.countDocuments({ tenant: tenantId, recipe: bom._id })).toBe(0);
  });

  it("a recipe that does not exist or is inactive is refused with BOM_NOT_FOUND", async () => {
    const res = await produce(new mongoose.Types.ObjectId(), { quantity: 1 });
    expect(res.status).toBe(404);
    expect(res.body.error?.code).toBe("BOM_NOT_FOUND");

    const inactive = await makeBom([{ product: flour._id, quantity: 1 }], { isActive: false });
    const res2 = await produce(inactive._id, { quantity: 1 });
    expect(res2.status).toBe(404);
    expect(await totalOf(flour)).toBe(20);
  });

  it("a sucursal user cannot produce: 403", async () => {
    const bom = await makeBom([{ product: flour._id, quantity: 1 }]);
    const seller = await User.create({ tenant: tenantId, fullName: `Sucursal ${++ip}`, email: `suc-${++ip}@test.local`, passwordHash: "not-used", role: "sucursal" });
    const token = jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
    const res = await request(app)
      .post(`/api/bill-of-materials/${bom._id}/produce`)
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", `10.36.1.${++ip}`)
      .send({ quantity: 1 });
    expect(res.status).toBe(403);
    expect(await totalOf(flour)).toBe(20);
  });

  it("a repeated ingredient is consumed in full: both lines are deducted", async () => {
    const bom = await makeBom([
      { product: flour._id, quantity: 3 },
      { product: flour._id, quantity: 2 },
    ]);
    const res = await produce(bom._id, { quantity: 1 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await totalOf(flour)).toBe(15);
  });

  // Known defect (KAN-36): the shortage check compares each line with the stock alone, not with the
  // sum of the lines that use the same product. Stock 4 with 3 + 2 needed passes both checks and
  // drives the stock to -1. Expected: refused with INSUFFICIENT_STOCK, nothing consumed.
  // When fixed this starts failing: turn it into it().
  it.fails("a repeated ingredient whose total exceeds the stock is refused, not taken below zero", async () => {
    await Product.updateOne({ _id: flour._id }, { stock: 4 });
    const bom = await makeBom([
      { product: flour._id, quantity: 3 },
      { product: flour._id, quantity: 2 },
    ]);
    const res = await produce(bom._id, { quantity: 1 });
    expect(res.status).toBe(422);
    expect(await totalOf(flour)).toBe(4);
  });

  // Known defect (KAN-36): production moves stock only in the product total. The finished units
  // never reach the central deposit, so a place count will not match the total afterwards.
  it.fails("the finished units enter the central deposit as well as the product total", async () => {
    const bom = await makeBom([{ product: flour._id, quantity: 1 }]);
    await produce(bom._id, { quantity: 1 });
    const placeStock = (await LocationStock.findOne({ tenant: tenantId, location: central._id, product: bread._id }).lean())?.stock ?? 0;
    expect(placeStock).toBe(10);
  });

  // Known defect (KAN-36): the finished units are added with $inc and no StockMovement, so the
  // history of the finished product has no entry for the production. Expected: one ENTRADA.
  it.fails("the finished units leave one ENTRADA movement in the product history", async () => {
    const bom = await makeBom([{ product: flour._id, quantity: 1 }]);
    await produce(bom._id, { quantity: 1 });
    const moves = await StockMovement.find({ tenant: tenantId, product: bread._id, type: "ENTRADA" }).lean();
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ quantity: 10 });
  });
});
