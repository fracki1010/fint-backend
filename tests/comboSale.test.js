/**
 * @fileoverview A combo sale takes stock from each component, reverts it on delete, and refuses returns.
 */

require("./helpers/openCashClosing");
const mongoose = require("mongoose");
const request = require("supertest");
const jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const { openCashClosing } = require("./helpers/openCashClosing");
const { expandItemsForStock, sumDemandByProduct } = require("../src/utils/stockDemand");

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
const Combo = require("../src/models/combo.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;
let tenantId;
let token;
let central;
let client;
let ip = 300;
let protein;
let creatine;
let combo;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "Combo Sale", plan: "app_base", complements: ["combos"] });
  tenantId = tenant._id;
  await openCashClosing(tenantId);
  const admin = await User.create({ tenant: tenantId, fullName: "Dueño Combos", email: "dueno-combos@test.local", passwordHash: "not-used", role: "admin" });
  token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
  client = await Client.create({ tenant: tenantId, name: "Consumidor Final", phone: "3511234567" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

// Stock is seeded on the product and on the central deposit, the same way the sale reads it.
const seedProduct = async (name, stock, costPrice) => {
  const product = await Product.create({ tenant: tenantId, name, price: 10, costPrice, stock });
  await LocationStock.create({ tenant: tenantId, location: central._id, product: product._id, stock });
  return product;
};

const stockOf = async (product) =>
  (await LocationStock.findOne({ tenant: tenantId, location: central._id, product: product._id }).lean()).stock;

beforeEach(async () => {
  await Promise.all([
    Product.deleteMany({ tenant: tenantId }),
    LocationStock.deleteMany({ tenant: tenantId }),
    Combo.deleteMany({ tenant: tenantId }),
  ]);
  protein = await seedProduct(`Proteina ${++ip}`, 10, 2);
  creatine = await seedProduct(`Creatina ${ip}`, 4, 3);
  combo = await Combo.create({
    tenant: tenantId,
    name: `Pack ${ip}`,
    price: 20,
    components: [
      { productId: protein._id, quantity: 1 },
      { productId: creatine._id, quantity: 2 },
    ],
  });
});

const sellCombo = (quantity) =>
  request(app)
    .post("/api/orders")
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", `10.30.0.${++ip}`)
    .send({
      client: client._id.toString(),
      items: [{ product: combo.name, comboId: combo._id.toString(), quantity, price: 20 }],
      totalAmount: quantity * 20,
      salesStatus: "Confirmada",
      paymentStatus: "Pagado",
      paymentMethod: "Efectivo",
      deliveryStatus: "Entregada",
      location: "",
    });

describe("combo sales", () => {
  it("takes each component from stock and stores the combo with its snapshot", async () => {
    const res = await sellCombo(2);
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    expect(await stockOf(protein)).toBe(8);
    expect(await stockOf(creatine)).toBe(0);

    const [line] = res.body.items;
    expect(String(line.comboId)).toBe(String(combo._id));
    expect(line.price).toBe(20);
    expect(line.unitCostAtSale).toBe(8);
    expect(line.components.map((c) => c.quantity)).toEqual([1, 2]);
  });

  it("refuses the sale when a component is short and changes nothing", async () => {
    const res = await sellCombo(3);
    expect(res.status).toBe(409);
    expect(await stockOf(protein)).toBe(10);
    expect(await stockOf(creatine)).toBe(4);
  });

  it("gives component stock back when the sale is deleted", async () => {
    const sale = await sellCombo(2);
    expect(sale.status).toBe(201);
    const removed = await request(app)
      .delete(`/api/orders/${sale.body._id}`)
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", `10.30.0.${++ip}`);
    expect(removed.status, JSON.stringify(removed.body)).toBeLessThan(300);
    expect(await stockOf(protein)).toBe(10);
    expect(await stockOf(creatine)).toBe(4);
  });

  it("refuses a return of a combo sale", async () => {
    const sale = await sellCombo(1);
    const res = await request(app)
      .post(`/api/orders/${sale.body._id}/returns`)
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", `10.30.0.${++ip}`)
      .send({ items: [{ productId: protein._id.toString(), quantity: 1 }] });
    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain("COMBO_RETURN_NOT_SUPPORTED");
  });
});

describe("stock demand with combos", () => {
  const id = (n) => new mongoose.Types.ObjectId(n);

  it("expands a combo line into its components, scaled by the combos sold", () => {
    const a = id("aaaaaaaaaaaaaaaaaaaaaaaa");
    const b = id("bbbbbbbbbbbbbbbbbbbbbbbb");
    const lines = expandItemsForStock([
      { comboId: id("cccccccccccccccccccccccc"), quantity: 3, components: [
        { productId: a, name: "A", quantity: 1 },
        { productId: b, name: "B", quantity: 2 },
      ] },
      { productId: a, quantity: 1, presentationId: null },
    ]);
    expect(lines.map((l) => l.quantity)).toEqual([3, 6, 1]);
  });

  it("sums demand per product across a combo and a plain line", () => {
    const a = id("aaaaaaaaaaaaaaaaaaaaaaaa");
    const products = new Map([[String(a), { stock: 10 }]]);
    const demand = sumDemandByProduct(
      [{ items: [
        { comboId: id("cccccccccccccccccccccccc"), quantity: 2, components: [{ productId: a, name: "A", quantity: 1 }] },
        { productId: a, quantity: 4 },
      ] }],
      products,
    );
    expect(demand.get(String(a))).toBe(6);
  });
});
