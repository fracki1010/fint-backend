require("./helpers/openCashClosing");
/**
 * @fileoverview Only the client's name is required. CUIT/DNI and IVA condition are needed only to invoice.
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
const LocationStock = require("../src/models/locationStock.model");
const Location = require("../src/models/location.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let app;
let token;
let tenantId;
let central;
let product;
let ip = 150;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "Fiscal Data Store", plan: "app_base" });
  tenantId = tenant._id;
  await openCashClosing(tenantId);
  const admin = await User.create({ tenant: tenantId, fullName: "Dueño Fiscal", email: "dueno-fiscal@test.local", passwordHash: "not-used", role: "admin" });
  token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
  central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([Client.deleteMany({ tenant: tenantId }), Product.deleteMany({ tenant: tenantId }), LocationStock.deleteMany({ tenant: tenantId })]);
  product = await Product.create({ tenant: tenantId, name: `Fiscal ${++ip}`, price: 100, costPrice: 50, stock: 10 });
  await LocationStock.create({ tenant: tenantId, location: central._id, product: product._id, stock: 10 });
});

const api = (method, path, body) =>
  request(app)[method](`/api/clients${path}`)
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", `10.13.0.${++ip}`)
    .send(body);

describe("registering and editing a client", () => {
  it("needs only the name", async () => {
    const res = await api("post", "", { name: "Solo nombre" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.phone).toBeUndefined();
    expect(res.body.email).toBeUndefined();
  });

  it("accepts empty optional fields, including an empty email and phone", async () => {
    const res = await api("post", "", { name: "Vacío", phone: "", email: "", taxId: "", ivaCondition: "", address: "" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it("rejects a malformed email when one is typed", async () => {
    const res = await api("post", "", { name: "Mail malo", email: "no-es-mail" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toContain("Email inválido");
  });

  it("rejects an IVA condition outside the list", async () => {
    const res = await api("post", "", { name: "IVA raro", ivaCondition: "Otra cosa" });
    expect(res.status).toBe(400);
  });

  it("edits a phoneless client while other clients exist, without a false duplicate", async () => {
    await api("post", "", { name: "Con teléfono", phone: "3511110000" });
    const created = await api("post", "", { name: "Sin teléfono" });
    const res = await api("put", `/${created.body._id}`, { name: "Sin teléfono editado", phone: "", email: "", taxId: "", ivaCondition: "Monotributista" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.name).toBe("Sin teléfono editado");
    expect(res.body.ivaCondition).toBe("Monotributista");
  });
});

describe("invoicing needs the client's fiscal data", () => {
  const sale = (clientId, vouchersToGenerate) =>
    request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", `10.13.1.${++ip}`)
      .send({
        client: clientId,
        items: [{ product: product.name, productId: product._id.toString(), quantity: 2, price: 100 }],
        totalAmount: 200,
        salesStatus: "Confirmada",
        paymentStatus: "Pagado",
        paymentMethod: "Efectivo",
        deliveryStatus: "Entregada",
        ...(vouchersToGenerate ? { vouchersToGenerate } : {}),
      });

  it("refuses an invoiced sale to a client without CUIT/DNI or IVA condition, and moves no stock", async () => {
    const client = await Client.create({ tenant: tenantId, name: "Sin datos fiscales" });
    const res = await sale(client._id.toString(), ["invoice"]);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(JSON.stringify(res.body)).toContain("CLIENT_FISCAL_DATA_REQUIRED");
    expect((await LocationStock.findOne({ tenant: tenantId, product: product._id }).lean()).stock).toBe(10);
  });

  it("still allows a sale without an invoice to the same client", async () => {
    const client = await Client.create({ tenant: tenantId, name: "Sin datos fiscales" });
    const res = await sale(client._id.toString(), ["receipt"]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });

  it("allows the invoice once the client has CUIT/DNI and IVA condition", async () => {
    const client = await Client.create({ tenant: tenantId, name: "Fiscal completo", taxId: "20123456786", ivaCondition: "Responsable Inscripto" });
    const res = await sale(client._id.toString(), ["invoice"]);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  });
});

describe("Consumidor Final never needs fiscal data and is never invoiced", () => {
  const { ensureGenericClient } = require("../src/services/genericClientService");

  it("a sale to Consumidor Final asking for an invoice goes through without fiscal data, and no invoice is requested", async () => {
    const generic = await ensureGenericClient(tenantId);
    const res = await request(app)
      .post("/api/orders")
      .set("Authorization", `Bearer ${token}`)
      .set("X-Forwarded-For", `10.13.2.${++ip}`)
      .send({
        client: generic._id.toString(),
        items: [{ product: product.name, productId: product._id.toString(), quantity: 1, price: 100 }],
        totalAmount: 100,
        salesStatus: "Confirmada",
        paymentStatus: "Pagado",
        paymentMethod: "Efectivo",
        deliveryStatus: "Entregada",
        vouchersToGenerate: ["invoice"],
      });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect((await LocationStock.findOne({ tenant: tenantId, product: product._id }).lean()).stock).toBe(9);
  });
});
