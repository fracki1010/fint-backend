/**
 * @fileoverview A combo component can be a product presentation: the combo stores it, the sale
 * takes stock in presentation units and snapshots the presentation cost.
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
const Combo = require("../src/models/combo.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;
let tenantId;
let token;
let central;
let client;
let ip = 400;
let gummies;
let boxId;
let combo;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "Combo Presentation", plan: "app_base", complements: ["combos"] });
  tenantId = tenant._id;
  await openCashClosing(tenantId);
  const admin = await User.create({ tenant: tenantId, fullName: "Dueño Presentaciones", email: "dueno-pres@test.local", passwordHash: "not-used", role: "admin" });
  token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
  client = await Client.create({ tenant: tenantId, name: "Consumidor Final", phone: "3511234567" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([
    Product.deleteMany({ tenant: tenantId }),
    LocationStock.deleteMany({ tenant: tenantId }),
    Combo.deleteMany({ tenant: tenantId }),
  ]);
  // Base price 0 on purpose: the product is only sold by its box presentation.
  gummies = await Product.create({
    tenant: tenantId,
    name: `Goma ${++ip}`,
    price: 0,
    costPrice: 0,
    stock: 24,
    presentations: [{ name: "Caja x12", equivalentQty: 12, price: 50, cost: 30 }],
  });
  boxId = gummies.presentations[0]._id;
  await LocationStock.create({ tenant: tenantId, location: central._id, product: gummies._id, stock: 24 });
  const other = await Product.create({ tenant: tenantId, name: `Borrador ${ip}`, price: 10, costPrice: 4, stock: 5 });
  await LocationStock.create({ tenant: tenantId, location: central._id, product: other._id, stock: 5 });
  combo = await Combo.create({
    tenant: tenantId,
    name: `Kit ${ip}`,
    price: 60,
    components: [
      { productId: gummies._id, presentationId: boxId, quantity: 1 },
      { productId: other._id, quantity: 1 },
    ],
  });
});

const stockOf = async (product) =>
  (await LocationStock.findOne({ tenant: tenantId, location: central._id, product: product._id }).lean()).stock;

describe("combo components with a presentation", () => {
  it("stores the presentation on the combo component", async () => {
    const stored = await Combo.findById(combo._id).lean();
    expect(String(stored.components[0].presentationId)).toBe(String(boxId));
    expect(stored.components[1].presentationId).toBeNull();
  });

  it("refuses a presentation that does not belong to the component product", async () => {
    const res = await request(app)
      .post("/api/combos")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", `10.40.0.${++ip}`)
      .send({
        name: `Mal ${ip}`,
        price: 60,
        components: [
          { productId: gummies._id.toString(), presentationId: new mongoose.Types.ObjectId().toString(), quantity: 1 },
          { productId: (await Product.findOne({ tenant: tenantId, name: /Borrador/ }))._id.toString(), quantity: 1 },
        ],
      });
    expect(res.status, JSON.stringify(res.body)).toBe(400);
  });

  it("takes stock in presentation units and snapshots the presentation cost", async () => {
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", `10.40.0.${++ip}`)
      .send({
        client: client._id.toString(),
        items: [{ product: combo.name, comboId: combo._id.toString(), quantity: 2, price: 60 }],
        totalAmount: 120,
        salesStatus: "Confirmada",
        paymentStatus: "Pagado",
        paymentMethod: "Efectivo",
        deliveryStatus: "Entregada",
        location: "",
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);

    // 2 combos x 1 box x 12 units per box = 24 units of gummies.
    expect(await stockOf(gummies)).toBe(0);
    const other = await Product.findOne({ tenant: tenantId, name: /Borrador/ });
    expect(await stockOf(other)).toBe(3);

    const [line] = res.body.items;
    expect(line.components[0].presentationId).toBeDefined();
    // Snapshot: 2 x (box cost 30 + eraser cost 4) = 68.
    expect(line.unitCostAtSale).toBe(34);
  });
});
