/**
 * @fileoverview A client can be registered by name alone. The phone stays unique when it is given.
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

let mongoServer;
let app;
let token;
let tenantId;
let ip = 120;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  app = createApp({ allowedOrigins: ["http://localhost:5173"] });
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));

  const tenant = await Tenant.create({ name: "Optional Phone Store", plan: "app_base" });
  tenantId = tenant._id;
  const admin = await User.create({ tenant: tenantId, fullName: "Dueño Clientes", email: "dueno-clientes@test.local", passwordHash: "not-used", role: "admin" });
  token = jwt.sign({ userId: admin._id.toString() }, process.env.JWT_SECRET, { expiresIn: "1h" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

const createClient = (body) =>
  request(app)
    .post("/api/clients")
    .set("Authorization", `Bearer ${token}`)
    .set("X-Forwarded-For", `10.12.0.${++ip}`)
    .send(body);

describe("registering a client", () => {
  it("needs only the name", async () => {
    const res = await createClient({ name: "Solo nombre" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.name).toBe("Solo nombre");
    expect(res.body.phone).toBeUndefined();
  });

  it("accepts several phoneless clients in the same tenant", async () => {
    expect((await createClient({ name: "Sin teléfono A", phone: "" })).status).toBe(201);
    expect((await createClient({ name: "Sin teléfono B" })).status).toBe(201);
    expect(await Client.countDocuments({ tenant: tenantId, phone: { $exists: false } })).toBeGreaterThanOrEqual(3);
  });

  it("still refuses a phone that another client already has", async () => {
    expect((await createClient({ name: "Con teléfono", phone: "3519999999" })).status).toBe(201);
    const res = await createClient({ name: "Duplicado", phone: "3519999999" });
    expect(res.status).toBe(409);
    expect(res.body.code ?? JSON.stringify(res.body)).toContain("CLIENT_PHONE_ALREADY_EXISTS");
  });
});
