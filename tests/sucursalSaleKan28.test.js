const { openCashClosing } = require("./helpers/openCashClosing");
/**
 * @fileoverview KAN-28: a sucursal sale is one operation. Price, payment, stock and commission
 * come from the server, and any failure leaves stock, orders, payments and commissions as they were.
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
const Client = require("../src/models/client.model");
const Location = require("../src/models/location.model");
const { Product } = require("../src/models/product.model");
const LocationStock = require("../src/models/locationStock.model");
const Order = require("../src/models/order.model");
const IdempotencyKey = require("../src/models/idempotencyKey.model");

let mongoServer;
let app;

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

afterEach(() => {
  vi.restoreAllMocks();
});

async function setupTenant(name, { withOpenCash = true } = {}) {
  const tenant = await Tenant.create({ name, plan: "app_base", complements: [] });
  const tenantId = tenant._id;
  if (withOpenCash) await openCashClosing(tenantId);

  const place = await Location.create({ tenant: tenantId, name: `${name} Sucursal`, kind: "sucursal" });
  const otherPlace = await Location.create({ tenant: tenantId, name: `${name} Otra`, kind: "sucursal" });
  const seller = await User.create({
    tenant: tenantId,
    fullName: "Vendedora",
    email: `vendedora-${tenantId}@test.local`,
    passwordHash: "not-used",
    role: "sucursal",
    location: place._id,
    commissionPercent: 10,
  });
  const generic = await Client.create({ tenant: tenantId, name: "Consumidor Final", phone: "0000000000" });
  const realClient = await Client.create({ tenant: tenantId, name: "Cliente Real", phone: "1111111111", cuit: "20111111112" });

  // Catalog price 100, cost 50.
  const product = await Product.create({ tenant: tenantId, name: `Jugo ${name}`, stock: 1000, price: 100, costPrice: 50 });
  // Second product: catalog price 40, cost 20.
  const second = await Product.create({ tenant: tenantId, name: `Agua ${name}`, stock: 1000, price: 40, costPrice: 20 });
  await LocationStock.create({ tenant: tenantId, location: place._id, product: product._id, stock: 1000 });
  await LocationStock.create({ tenant: tenantId, location: place._id, product: second._id, stock: 1000 });
  await LocationStock.create({ tenant: tenantId, location: otherPlace._id, product: product._id, stock: 1000 });

  return {
    tenantId,
    place,
    otherPlace,
    seller,
    token: jwt.sign({ userId: seller._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" }),
    genericClientId: generic._id.toString(),
    realClientId: realClient._id.toString(),
    productId: product._id.toString(),
    secondId: second._id.toString(),
  };
}

async function placeStock(ctx, productId) {
  const row = await LocationStock.findOne({ tenant: ctx.tenantId, location: ctx.place._id, product: productId }).lean();
  return row.stock;
}

describe("KAN-28 venta compuesta de sucursal", () => {
  let ctx;

  beforeAll(async () => {
    ctx = await setupTenant("Compuesta");
  });

  it("caso feliz: orden, stock del lugar, pago y comisión en una operación", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${ctx.token}`)
      .set("X-Forwarded-For", "10.28.0.1")
      .send({
        client: ctx.genericClientId,
        items: [
          { product: "Jugo", productId: ctx.productId, quantity: 2, price: 1 },
          { product: "Agua", productId: ctx.secondId, quantity: 1, price: 1 },
        ],
        totalAmount: 240,
        paymentMethod: "cash",
        paymentSplits: [{ method: "cash", amount: 240 }],
      });

    expect(res.status).toBe(201);
    const stored = await Order.findById(res.body._id).lean();
    expect(stored.totalAmount).toBe(240);
    expect(stored.paymentStatus).toBe("Pagado");
    expect(stored.paymentSplits).toEqual([expect.objectContaining({ method: "cash", amount: 240 })]);
    // margin: 2 x 50 + 1 x 20 = 120; 10% = 12
    expect(stored.commission).toBe(12);
    expect(await placeStock(ctx, ctx.productId)).toBe(998);
    expect(await placeStock(ctx, ctx.secondId)).toBe(999);
  });

  it("precio manipulado: el servidor guarda el precio de catálogo, no el del cliente", async () => {
    const before = await placeStock(ctx, ctx.productId);
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${ctx.token}`)
      .set("X-Forwarded-For", "10.28.0.2")
      .send({
        client: ctx.genericClientId,
        items: [{ product: "Jugo", productId: ctx.productId, quantity: 1, price: 1 }],
        totalAmount: 1,
        paymentMethod: "cash",
        paymentSplits: [{ method: "cash", amount: 100 }],
      });

    expect(res.status).toBe(201);
    const stored = await Order.findById(res.body._id).lean();
    expect(stored.items[0].price).toBe(100);
    expect(stored.totalAmount).toBe(100);
    expect(await placeStock(ctx, ctx.productId)).toBe(before - 1);
  });

  it("stock insuficiente en la segunda línea: no queda nada a medias", async () => {
    await LocationStock.updateOne({ tenant: ctx.tenantId, location: ctx.place._id, product: ctx.secondId }, { stock: 0 });
    const ordersBefore = await Order.countDocuments({ tenant: ctx.tenantId });
    const jugoBefore = await placeStock(ctx, ctx.productId);

    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${ctx.token}`)
      .set("X-Forwarded-For", "10.28.0.3")
      .send({
        client: ctx.genericClientId,
        items: [
          { product: "Jugo", productId: ctx.productId, quantity: 1, price: 100 },
          { product: "Agua", productId: ctx.secondId, quantity: 1, price: 40 },
        ],
        totalAmount: 140,
        paymentMethod: "cash",
        paymentSplits: [{ method: "cash", amount: 140 }],
      });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await Order.countDocuments({ tenant: ctx.tenantId })).toBe(ordersBefore);
    expect(await placeStock(ctx, ctx.productId)).toBe(jugoBefore);
    await LocationStock.updateOne({ tenant: ctx.tenantId, location: ctx.place._id, product: ctx.secondId }, { stock: 999 });
  });

  it("falla después de descontar stock: la transacción revierte todo", async () => {
    const ordersBefore = await Order.countDocuments({ tenant: ctx.tenantId });
    const jugoBefore = await placeStock(ctx, ctx.productId);
    // Idempotency-Key is saved inside the transaction, after stock moves: fail it on purpose.
    vi.spyOn(IdempotencyKey, "create").mockRejectedValueOnce(new Error("fallo simulado al guardar"));

    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${ctx.token}`)
      .set("X-Forwarded-For", "10.28.0.4")
      .set("Idempotency-Key", "kan28-falla-1")
      .send({
        client: ctx.genericClientId,
        items: [{ product: "Jugo", productId: ctx.productId, quantity: 3, price: 100 }],
        totalAmount: 300,
        paymentMethod: "cash",
        paymentSplits: [{ method: "cash", amount: 300 }],
      });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await Order.countDocuments({ tenant: ctx.tenantId })).toBe(ordersBefore);
    expect(await placeStock(ctx, ctx.productId)).toBe(jugoBefore);
  });

  it("reintento con la misma Idempotency-Key: una sola orden y un solo descuento", async () => {
    const jugoBefore = await placeStock(ctx, ctx.productId);
    const body = {
      client: ctx.genericClientId,
      items: [{ product: "Jugo", productId: ctx.productId, quantity: 1, price: 100 }],
      totalAmount: 100,
      paymentMethod: "cash",
      paymentSplits: [{ method: "cash", amount: 100 }],
    };

    const first = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${ctx.token}`)
      .set("X-Forwarded-For", "10.28.0.5")
      .set("Idempotency-Key", "kan28-reintento-1")
      .send(body);
    const second = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${ctx.token}`)
      .set("X-Forwarded-For", "10.28.0.6")
      .set("Idempotency-Key", "kan28-reintento-1")
      .send(body);

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body._id).toBe(first.body._id);
    expect(await Order.countDocuments({ tenant: ctx.tenantId, _id: first.body._id })).toBe(1);
    expect(await placeStock(ctx, ctx.productId)).toBe(jugoBefore - 1);
  });

  it("misma Idempotency-Key con otro cuerpo: se rechaza y no reutiliza la orden anterior", async () => {
    const jugoBefore = await placeStock(ctx, ctx.productId);
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${ctx.token}`)
      .set("X-Forwarded-For", "10.28.0.7")
      .set("Idempotency-Key", "kan28-reintento-1")
      .send({
        client: ctx.genericClientId,
        items: [{ product: "Jugo", productId: ctx.productId, quantity: 5, price: 100 }],
        totalAmount: 500,
        paymentMethod: "cash",
        paymentSplits: [{ method: "cash", amount: 500 }],
      });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await placeStock(ctx, ctx.productId)).toBe(jugoBefore);
  });

  it("venta con factura a cliente real desde sucursal: 403 antes de tocar stock", async () => {
    const jugoBefore = await placeStock(ctx, ctx.productId);
    const ordersBefore = await Order.countDocuments({ tenant: ctx.tenantId });
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${ctx.token}`)
      .set("X-Forwarded-For", "10.28.0.8")
      .send({
        client: ctx.realClientId,
        items: [{ product: "Jugo", productId: ctx.productId, quantity: 1, price: 100 }],
        totalAmount: 100,
        paymentMethod: "cash",
        paymentSplits: [{ method: "cash", amount: 100 }],
      });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("SUCURSAL_CONSUMIDOR_FINAL_ONLY");
    expect(await placeStock(ctx, ctx.productId)).toBe(jugoBefore);
    expect(await Order.countDocuments({ tenant: ctx.tenantId })).toBe(ordersBefore);
  });

  it("la venta queda en el lugar del usuario aunque el request mande otro location", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${ctx.token}`)
      .set("X-Forwarded-For", "10.28.0.9")
      .send({
        client: ctx.genericClientId,
        location: ctx.otherPlace._id.toString(),
        items: [{ product: "Jugo", productId: ctx.productId, quantity: 1, price: 100 }],
        totalAmount: 100,
        paymentMethod: "cash",
        paymentSplits: [{ method: "cash", amount: 100 }],
      });

    expect(res.status).toBe(201);
    const stored = await Order.findById(res.body._id).lean();
    expect(String(stored.location)).toBe(String(ctx.place._id));
  });
});

describe("KAN-28 sin caja abierta", () => {
  it("la venta se rechaza con 409 y no tiene efectos", async () => {
    const ctx = await setupTenant("SinCaja", { withOpenCash: false });
    const jugoBefore = await placeStock(ctx, ctx.productId);
    const ordersBefore = await Order.countDocuments({ tenant: ctx.tenantId });

    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${ctx.token}`)
      .set("X-Forwarded-For", "10.28.1.1")
      .send({
        client: ctx.genericClientId,
        items: [{ product: "Jugo", productId: ctx.productId, quantity: 1, price: 100 }],
        totalAmount: 100,
        paymentMethod: "cash",
        paymentSplits: [{ method: "cash", amount: 100 }],
      });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("CASH_CLOSED");
    expect(await placeStock(ctx, ctx.productId)).toBe(jugoBefore);
    expect(await Order.countDocuments({ tenant: ctx.tenantId })).toBe(ordersBefore);
  });
});
