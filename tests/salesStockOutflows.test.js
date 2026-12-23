require("./helpers/openCashClosing");
/**
 * @fileoverview KAN-32: every sale takes stock from the place it is made from, exactly, with one
 * SALIDA movement per line, and a failed or repeated sale never leaves stock half-moved.
 * Edits that change item quantities are not part of the order API (updateOrder only changes
 * state and payment), so they are covered as todo until that behaviour is decided.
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
const Client = require("../src/models/client.model");
const Location = require("../src/models/location.model");
const LocationStock = require("../src/models/locationStock.model");
const StockMovement = require("../src/models/stockMovement.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;
let tenantId;
let adminToken;
let central;
let branch;
let client;
let product;
let ip = 300;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "KAN-32 Store", plan: "app_base", complements: ["multi_location"] });
  tenantId = tenant._id;
  await openCashClosing(tenantId);

  const admin = await User.create({ tenant: tenantId, fullName: "Dueño KAN-32", email: "dueno-kan32@test.local", passwordHash: "not-used", role: "admin" });
  adminToken = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

  central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
  branch = await Location.create({ tenant: tenantId, name: "SUR", kind: "sucursal" });
  client = await Client.create({ tenant: tenantId, name: "Consumidor Final", phone: "3510000000" });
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
  ]);
  product = await Product.create({ tenant: tenantId, name: `Salida ${++ip}`, price: 100, costPrice: 50, stock: 10 });
  await LocationStock.create({ tenant: tenantId, location: central._id, product: product._id, stock: 5 });
  await LocationStock.create({ tenant: tenantId, location: branch._id, product: product._id, stock: 5 });
});

const stockAt = async (location) =>
  (await LocationStock.findOne({ tenant: tenantId, location: location._id, product: product._id }).lean())?.stock ?? 0;

const productStock = async () => (await Product.findById(product._id).lean()).stock;

const movementsOf = (orderId) => StockMovement.find({ tenant: tenantId, order: orderId }).lean();

// One body builder for every case; items lets a case send several lines.
const saleBody = ({ items, location, delivered = true, paid = true } = {}) => {
  const body = {
    client: client._id.toString(),
    items: items ?? [{ product: product.name, productId: product._id.toString(), quantity: 1, price: 100 }],
    totalAmount: (items ?? [{ quantity: 1, price: 100 }]).reduce((sum, i) => sum + i.quantity * i.price, 0),
    salesStatus: "Confirmada",
    paymentStatus: paid ? "Pagado" : "Pendiente",
    paymentMethod: "Efectivo",
    ...(delivered ? { deliveryStatus: "Entregada" } : {}),
  };
  if (location) body.location = location.toString();
  return body;
};

const post = (token, body) =>
  request(app)
    .post("/api/orders")
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", `10.32.0.${++ip}`)
    .send(body);

const line = (quantity, price = 100) => ({ product: product.name, productId: product._id.toString(), quantity, price });

describe("KAN-32 salidas por venta", () => {
  it("a simple sale takes exactly the quantity from its place and writes one SALIDA per line", async () => {
    const res = await post(adminToken, saleBody({ location: branch._id, items: [line(2)] }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    expect(await stockAt(branch)).toBe(3);
    expect(await stockAt(central)).toBe(5);
    expect(await productStock()).toBe(8);

    const moves = await movementsOf(res.body._id);
    expect(moves).toHaveLength(1);
    // stockBefore and stockAfter are the product total, not the place: the place is only on the order.
    expect(moves[0]).toMatchObject({ type: "SALIDA", quantity: 2, stockBefore: 10, stockAfter: 8 });
  });

  it("a presentation sale takes its equivalent base units per presentation sold", async () => {
    // A box of 12: two boxes sold take 24 base units from the branch.
    const boxed = await Product.create({
      tenant: tenantId,
      name: `Caja ${++ip}`,
      price: 0,
      costPrice: 0,
      stock: 24,
      presentations: [{ name: "Caja x12", equivalentQty: 12, price: 1000, cost: 600 }],
    });
    await LocationStock.create({ tenant: tenantId, location: branch._id, product: boxed._id, stock: 24 });
    const presentationId = boxed.presentations[0]._id.toString();

    const res = await post(adminToken, saleBody({
      location: branch._id,
      items: [{ product: boxed.name, productId: boxed._id.toString(), presentationId, quantity: 2, price: 1000 }],
    }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    const left = await LocationStock.findOne({ tenant: tenantId, location: branch._id, product: boxed._id }).lean();
    expect(left.stock).toBe(0);
    const moves = await movementsOf(res.body._id);
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ type: "SALIDA", quantity: 24, stockBefore: 24, stockAfter: 0 });
  });

  it("a fractional quantity (step 0.5) is taken exactly, with no rounding", async () => {
    const res = await post(adminToken, saleBody({ location: branch._id, items: [line(1.5)] }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await stockAt(branch)).toBe(3.5);
    expect((await movementsOf(res.body._id))[0].quantity).toBe(1.5);
  });

  it("the same product on two lines takes the sum of both lines, not only the last one", async () => {
    const res = await post(adminToken, saleBody({ location: branch._id, items: [line(2), line(1)] }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await stockAt(branch)).toBe(2);
    const total = (await movementsOf(res.body._id)).reduce((sum, m) => sum + m.quantity, 0);
    expect(total).toBe(3);
  });

  it("when the second line lacks stock, the first line is rolled back and nothing is saved", async () => {
    const before = { branch: await stockAt(branch), product: await productStock() };
    const res = await post(adminToken, saleBody({ location: branch._id, items: [line(2), line(50)] }));
    expect(res.status).toBe(409);
    expect(res.body.error?.code).toBe("INSUFFICIENT_STOCK");

    expect(await stockAt(branch)).toBe(before.branch);
    expect(await productStock()).toBe(before.product);
    expect(await StockMovement.countDocuments({ tenant: tenantId, product: product._id })).toBe(0);
  });

  it("an unpaid, undelivered sale does not take stock yet", async () => {
    const res = await post(adminToken, saleBody({ location: branch._id, items: [line(1)], delivered: false, paid: false }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await stockAt(branch)).toBe(5);
    expect(await movementsOf(res.body._id)).toHaveLength(0);
  });

  it("a sale without a place takes stock from the central deposit", async () => {
    const res = await post(adminToken, saleBody({ items: [line(1)] }));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(await stockAt(central)).toBe(4);
    expect(await stockAt(branch)).toBe(5);
  });

  // DELETE /api/orders/:id cancels the order (the document stays) and gives the stock back once.
  it("cancelling a sale that took stock gives every unit back to its place, once", async () => {
    const sale = await post(adminToken, saleBody({ location: branch._id, items: [line(2)] }));
    expect(sale.status).toBe(201);
    expect(await stockAt(branch)).toBe(3);

    const cancelled = await request(app)
      .delete(`/api/orders/${sale.body._id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", `10.32.1.${++ip}`);
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(await stockAt(branch)).toBe(5);
    expect(await productStock()).toBe(10);

    // A second cancel must not give the stock back again: stockApplied is already false.
    const again = await request(app)
      .delete(`/api/orders/${sale.body._id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", `10.32.2.${++ip}`);
    expect(again.status).toBe(200);
    expect(await stockAt(branch)).toBe(5);
    expect(await productStock()).toBe(10);
  });

  it("two simultaneous sales of the last unit: exactly one succeeds and stock never goes negative", async () => {
    await LocationStock.updateOne({ tenant: tenantId, location: branch._id, product: product._id }, { stock: 1 });
    const [a, b] = await Promise.all([
      post(adminToken, saleBody({ location: branch._id, items: [line(1)] })),
      post(adminToken, saleBody({ location: branch._id, items: [line(1)] })),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(1);
    expect(await stockAt(branch)).toBe(0);
  });
});

// Not covered here, each needs its own setup or a decision first:
// - Presentations (caja de N unidades): needs a product with presentations; see comboSale for the combo case.
// - WhatsApp bot sales (iaController ~2081, ~2308): needs the bot flow and its session fixtures.
// - Editing item quantities or products: updateOrder does not accept item changes yet; a decision is needed.
