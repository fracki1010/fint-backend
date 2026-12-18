/**
 * @fileoverview Member commission profile: owed (all non-cancelled sales), paid (recorded payments),
 * balance, and the access rules (admin only, requires team + locations complements).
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
const Order = require("../src/models/order.model");
const CommissionPayment = require("../src/models/commissionPayment.model");
const { Product } = require("../src/models/product.model");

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

const tokenFor = (user) => jwt.sign({ userId: user._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });

describe("member commission profile", () => {
  let tenantId;
  let seller;
  let admin;
  let sellerToken;
  let adminToken;

  beforeAll(async () => {
    const tenant = await Tenant.create({
      name: "Profile Store",
      plan: "app_base",
      complements: ["team_10", "multi_location"],
    });
    tenantId = tenant._id;

    const place = await Location.create({ tenant: tenantId, name: "Sucursal Sur", kind: "sucursal" });
    seller = await User.create({
      tenant: tenantId,
      fullName: "Vendedor Sur",
      email: "vendedor-profile@test.local",
      passwordHash: "not-used",
      role: "sucursal",
      location: place._id,
      commissionPercent: 10,
    });
    admin = await User.create({
      tenant: tenantId,
      fullName: "Dueño Profile",
      email: "dueno-profile@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    sellerToken = tokenFor(seller);
    adminToken = tokenFor(admin);

    const client = new mongoose.Types.ObjectId();
    const base = { tenant: tenantId, client, seller: seller._id, location: place._id };

    // Counted: 200 sold, commission 10.
    await Order.create({ ...base, totalAmount: 200, commission: 10, status: "Pendiente", salesStatus: "Pendiente" });
    // Counted: 50 sold, commission 2.5 (even though it is not paid).
    await Order.create({ ...base, totalAmount: 50, commission: 2.5, status: "Pendiente", salesStatus: "Confirmada" });
    // Not counted: cancelled sale.
    await Order.create({ ...base, totalAmount: 100, commission: 5, status: "Cancelada", salesStatus: "Cancelada" });
  });

  it("owes the commission of every non-cancelled sale, paid or not", async () => {
    const res = await request(app)
      .get(`/api/team/${seller._id}/commissions`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.3.0.1");

    expect(res.status).toBe(200);
    expect(res.body.member.fullName).toBe("Vendedor Sur");
    expect(res.body.member.commissionPercent).toBe(10);
    expect(res.body.member.location.name).toBe("Sucursal Sur");
    expect(res.body.summary).toEqual({
      salesCount: 2,
      totalSold: 250,
      totalCommission: 12.5,
      totalPaid: 0,
      balance: 12.5,
    });
  });

  it("records a payment and lowers the balance", async () => {
    const res = await request(app)
      .post(`/api/team/${seller._id}/commission-payments`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.3.0.2")
      .send({ amount: 5, note: "  Primera quincena  " });

    expect(res.status).toBe(201);
    const stored = await CommissionPayment.findById(res.body._id).lean();
    expect(stored.amount).toBe(5);
    expect(stored.note).toBe("Primera quincena");

    const after = await request(app)
      .get(`/api/team/${seller._id}/commissions`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.3.0.3");
    expect(after.body.summary.totalPaid).toBe(5);
    expect(after.body.summary.balance).toBe(7.5);
    expect(after.body.payments).toBeUndefined();

    const history = await request(app)
      .get(`/api/team/${seller._id}/commission-payments`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.3.0.3");
    expect(history.status).toBe(200);
    expect(history.body.payments).toHaveLength(1);
    expect(history.body.total).toBe(5);
  });

  it("saves per-product commissions and rejects products from another tenant or duplicates", async () => {
    const product = await Product.create({ tenant: tenantId, name: "Creatina", price: 10, stock: 0 });
    const foreign = await Product.create({
      tenant: new mongoose.Types.ObjectId(),
      name: "Ajeno",
      price: 10,
      stock: 0,
    });
    const patch = (body, ip) =>
      request(app)
        .patch(`/api/team/${seller._id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Forwarded-For", ip)
        .send(body);

    const saved = await patch({ productCommissions: [{ productId: String(product._id), percent: 15 }] }, "10.3.0.7");
    expect(saved.status).toBe(200);
    expect(saved.body.productCommissions).toEqual([{ productId: String(product._id), percent: 15 }]);

    const foreignRes = await patch({ productCommissions: [{ productId: String(foreign._id), percent: 5 }] }, "10.3.0.8");
    expect(foreignRes.status).toBe(400);

    const dup = await patch(
      {
        productCommissions: [
          { productId: String(product._id), percent: 5 },
          { productId: String(product._id), percent: 7 },
        ],
      },
      "10.3.0.9",
    );
    expect(dup.status).toBe(400);
  });

  it("filters the payment history by day and rejects malformed dates", async () => {
    // The controller buckets payments by business day, so "today" must use the same zone.
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());
    const future = "2999-01-01";

    const none = await request(app)
      .get(`/api/team/${seller._id}/commission-payments?from=${future}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.3.0.4");
    expect(none.body.payments).toHaveLength(0);
    expect(none.body.total).toBe(0);

    const inRange = await request(app)
      .get(`/api/team/${seller._id}/commission-payments?from=${today}&to=${today}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.3.0.5");
    expect(inRange.body.payments.length).toBeGreaterThanOrEqual(1);

    const bad = await request(app)
      .get(`/api/team/${seller._id}/commission-payments?from=01-12-2026`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.3.0.6");
    expect(bad.status).toBe(400);
  });

  it("rejects a payment above the balance", async () => {
    const res = await request(app)
      .post(`/api/team/${seller._id}/commission-payments`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.3.0.4")
      .send({ amount: 100 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("PAYMENT_EXCEEDS_BALANCE");
  });

  it("rejects a zero or missing amount", async () => {
    const res = await request(app)
      .post(`/api/team/${seller._id}/commission-payments`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.3.0.5")
      .send({ amount: 0 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_AMOUNT");
  });

  it("does not allow paying a member who is not a sucursal seller", async () => {
    const res = await request(app)
      .post(`/api/team/${admin._id}/commission-payments`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("X-Forwarded-For", "10.3.0.6")
      .send({ amount: 1 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("NOT_A_SELLER");
  });

  it("is hidden from the seller", async () => {
    const res = await request(app)
      .get(`/api/team/${seller._id}/commissions`)
      .set("Authorization", `Bearer ${sellerToken}`)
      .set("X-Forwarded-For", "10.3.0.7");

    expect(res.status).toBe(403);
  });
});

describe("member commission profile without the locations complement", () => {
  it("answers FEATURE_NOT_AVAILABLE when multi_location is not active", async () => {
    const tenant = await Tenant.create({ name: "Team Only", plan: "app_base", complements: ["team_10"] });
    const owner = await User.create({
      tenant: tenant._id,
      fullName: "Solo Equipo",
      email: "solo-equipo@test.local",
      passwordHash: "not-used",
      role: "admin",
    });
    const member = await User.create({
      tenant: tenant._id,
      fullName: "Miembro",
      email: "miembro-solo@test.local",
      passwordHash: "not-used",
      role: "ventas",
    });

    const res = await request(app)
      .get(`/api/team/${member._id}/commissions`)
      .set("Authorization", `Bearer ${tokenFor(owner)}`)
      .set("X-Forwarded-For", "10.3.1.1");

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FEATURE_NOT_AVAILABLE");
  });
});
