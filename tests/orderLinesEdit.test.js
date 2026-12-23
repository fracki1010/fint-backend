/**
 * @fileoverview KAN-32 edition of sale lines: stock moves by the difference in the sale's place, the total
 * and the client account follow, excess on a paid sale is returned in cash, and delivered sales refuse edits.
 */

require("./helpers/openCashClosing");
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
const Client = require("../src/models/client.model");
const Location = require("../src/models/location.model");
const LocationStock = require("../src/models/locationStock.model");
const StockMovement = require("../src/models/stockMovement.model");
const CashMovement = require("../src/models/cashMovement.model");
const ClientAccountEntry = require("../src/models/clientAccountEntry.model");
const Order = require("../src/models/order.model");
const Setting = require("../src/models/setting.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;
let tenantId;
let adminToken;
let branch;
let client;
let product;
let ip = 500;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "KAN-32 Edit", plan: "app_base", complements: ["multi_location"] });
  tenantId = tenant._id;
  await openCashClosing(tenantId);
  // Stock leaves the place when the sale is confirmed, so the edits below start from a stock-taking sale.
  await Setting.create({ tenant: tenantId, stockDeductionMoment: "confirmation" });
  const admin = await User.create({ tenant: tenantId, fullName: "Dueño Edición", email: "dueno-edit@test.local", passwordHash: "not-used", role: "admin" });
  adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  branch = await Location.create({ tenant: tenantId, name: "NORTE", kind: "sucursal" });
  client = await Client.create({ tenant: tenantId, name: "Cliente Edición", phone: "3510000001" });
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
    CashMovement.deleteMany({ tenant: tenantId }),
    ClientAccountEntry.deleteMany({ tenant: tenantId }),
    Order.deleteMany({ tenant: tenantId }),
  ]);
  product = await Product.create({ tenant: tenantId, name: `Editable ${++ip}`, price: 100, costPrice: 50, stock: 10 });
  await LocationStock.create({ tenant: tenantId, location: branch._id, product: product._id, stock: 10 });
});

const headers = () => ({ Authorization: `Bearer ${adminToken}`, "X-Forwarded-For": `10.50.0.${++ip}` });
const line = (quantity, price = 100) => ({ product: product.name, productId: product._id.toString(), quantity, price });

// Creates a sale at the branch. paid = true records the full payment in cash, delivered = true delivers it.
const createSale = async ({ quantity, paid, delivered = false }) => {
  const res = await request(app).post("/api/orders").set(headers()).send({
    client: client._id.toString(),
    items: [line(quantity)],
    totalAmount: quantity * 100,
    salesStatus: "Confirmada",
    paymentStatus: paid ? "Pagado" : "Pendiente",
    paymentMethod: paid ? "Efectivo" : "",
    ...(paid ? { paymentSplits: [{ method: "Efectivo", amount: quantity * 100 }] } : {}),
    ...(delivered ? { deliveryStatus: "Entregada" } : {}),
    location: branch._id.toString(),
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body._id;
};

const editLines = (orderId, items) =>
  request(app).put(`/api/orders/${orderId}/lines`).set(headers()).send({ items });

const branchStock = async () =>
  (await LocationStock.findOne({ tenant: tenantId, location: branch._id, product: product._id }).lean()).stock;

describe("KAN-32 edition of sale lines", () => {
  it("an unpaid sale: stock moves by the difference and the total follows", async () => {
    const orderId = await createSale({ quantity: 2, paid: false });
    expect(await branchStock()).toBe(8);

    const res = await editLines(orderId, [line(3)]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.totalAmount).toBe(300);
    expect(await branchStock()).toBe(7);
  });

  it("a paid sale that grows: the difference is charged to the client account", async () => {
    const orderId = await createSale({ quantity: 2, paid: true });
    const res = await editLines(orderId, [line(3)]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const charges = await ClientAccountEntry.find({ tenant: tenantId, order: orderId, type: "CHARGE" }).lean();
    expect(charges.map((c) => c.amount).sort()).toEqual([100, 200]);
    expect(res.body.paymentStatus).toBe("Parcial");
  });

  it("a paid sale that shrinks: the excess goes back as cash out with the original method", async () => {
    const orderId = await createSale({ quantity: 2, paid: true });
    const res = await editLines(orderId, [line(1)]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.totalAmount).toBe(100);

    const refunds = await CashMovement.find({ tenant: tenantId, category: "devolucion_venta" }).lean();
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ type: "expense", amount: 100 });
    expect(refunds[0].description).toContain("Efectivo");
    expect(await branchStock()).toBe(9);
  });

  it("every stock change leaves a movement and the original sale is not overwritten", async () => {
    const orderId = await createSale({ quantity: 2, paid: false });
    await editLines(orderId, [line(5)]);
    const moves = await StockMovement.find({ tenant: tenantId, order: orderId }).lean();
    expect(moves.length).toBeGreaterThanOrEqual(3);
    expect(moves.map((m) => m.type)).toContain("SALIDA");
  });

  it("refuses to edit a delivered sale and changes nothing", async () => {
    const orderId = await createSale({ quantity: 2, paid: true, delivered: true });
    const res = await editLines(orderId, [line(1)]);
    expect(res.status).toBe(409);
    expect(await branchStock()).toBe(8);
  });

  it("refuses an edit the place cannot cover and keeps the sale as it was", async () => {
    const orderId = await createSale({ quantity: 2, paid: false });
    const res = await editLines(orderId, [line(50)]);
    expect(res.status).toBe(409);
    const order = await Order.findById(orderId).lean();
    expect(order.totalAmount).toBe(200);
    expect(await branchStock()).toBe(8);
  });
});
