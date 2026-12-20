/**
 * @fileoverview Combo sales count per component in the dashboard top products and in inventory rotation.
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
const Order = require("../src/models/order.model");
const { Product } = require("../src/models/product.model");
const { loadRotationFacts } = require("../src/services/inventoryAnalyticsService");

let mongoServer;
let app;
let tenantId;
let token;
let central;
let client;
let ip = 400;
let protein;
let creatine;
let combo;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  // Background index builds hold collection locks; transactions would time out against them.
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "Combo Reports", plan: "app_base", complements: ["combos"] });
  tenantId = tenant._id;
  await openCashClosing(tenantId);
  const admin = await User.create({ tenant: tenantId, fullName: "Dueño Reportes", email: "dueno-reportes@test.local", passwordHash: "not-used", role: "admin" });
  token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
  client = await Client.create({ tenant: tenantId, name: "Consumidor Final", phone: "3517654321" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

const seedProduct = async (name, stock, costPrice) => {
  const product = await Product.create({ tenant: tenantId, name, price: 10, costPrice, stock });
  await LocationStock.create({ tenant: tenantId, location: central._id, product: product._id, stock });
  return product;
};

beforeEach(async () => {
  await Promise.all([
    Product.deleteMany({ tenant: tenantId }),
    LocationStock.deleteMany({ tenant: tenantId }),
    Combo.deleteMany({ tenant: tenantId }),
    Order.deleteMany({ tenant: tenantId }),
  ]);
  protein = await seedProduct(`Proteina ${++ip}`, 50, 2);
  creatine = await seedProduct(`Creatina ${ip}`, 50, 3);
  combo = await Combo.create({
    tenant: tenantId,
    name: `Pack ${ip}`,
    price: 20,
    components: [
      { productId: protein._id, quantity: 1 },
      { productId: creatine._id, quantity: 2 },
    ],
  });

  // Two combo units, plus one plain sale of protein: protein 2 + 1 = 3, creatine 2 * 2 = 4.
  const sell = (items, total) =>
    request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", `10.40.0.${++ip}`)
      .send({
        client: client._id.toString(),
        items,
        totalAmount: total,
        salesStatus: "Confirmada",
        paymentStatus: "Pagado",
        paymentMethod: "Efectivo",
        deliveryStatus: "Entregada",
        location: "",
      });

  const comboSale = await sell([{ product: combo.name, comboId: combo._id.toString(), quantity: 2, price: 20 }], 40);
  expect(comboSale.status, JSON.stringify(comboSale.body)).toBe(201);
  const plainSale = await sell(
    [{ product: protein.name, productId: protein._id.toString(), quantity: 1, price: 10 }],
    10,
  );
  expect(plainSale.status, JSON.stringify(plainSale.body)).toBe(201);
});

describe("combo sales in reports", () => {
  it("dashboard top products count the combo through its components", async () => {
    const res = await request(app)
      .get("/api/dashboard/summary")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", `10.40.1.${++ip}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const byName = Object.fromEntries(res.body.topProducts.map((row) => [row.name, row]));
    expect(byName[protein.name].quantitySold).toBe(3);
    expect(byName[creatine.name].quantitySold).toBe(4);
    expect(byName[combo.name]).toBeUndefined();
  });

  it("inventory rotation counts component volume and keeps combo revenue off the components", async () => {
    const facts = await loadRotationFacts(tenantId);
    const protein90 = facts.fastestMovers.find((row) => row.id === String(protein._id));
    const creatine90 = facts.fastestMovers.find((row) => row.id === String(creatine._id));

    expect(protein90.sold90).toBe(3);
    expect(creatine90.sold90).toBe(4);
    // Protein's own sale gives revenue 10 and cost 2; creatine gets no revenue or cost from the combo.
    expect(protein90.marginPct).toBe(80);
    expect(creatine90.marginPct).toBeNull();
  });
});
