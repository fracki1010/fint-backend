/**
 * @fileoverview KAN-32: a WhatsApp sale takes its quantity from the central deposit in the same
 * transaction as the tenant total, and refuses when the deposit lacks it.
 */

const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

process.env.NODE_ENV = "test";

const { takeSaleStockFromCentral } = require("../src/controllers/iaController");
const Tenant = require("../src/models/tenant.model");
const Location = require("../src/models/location.model");
const LocationStock = require("../src/models/locationStock.model");
const { Product } = require("../src/models/product.model");

let mongoServer;
let tenantId;
let central;
let product;

beforeAll(async () => {
  mongoServer = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongoServer.getUri());
  await Promise.allSettled(Object.values(mongoose.models).map((model) => model.init()));
  const tenant = await Tenant.create({ name: "WhatsApp Sales", plan: "app_base" });
  tenantId = tenant._id;
  central = await Location.create({ tenant: tenantId, name: "CENTRAL", kind: "deposito" });
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) await mongoServer.stop();
});

beforeEach(async () => {
  await Promise.all([Product.deleteMany({ tenant: tenantId }), LocationStock.deleteMany({ tenant: tenantId })]);
  product = await Product.create({ tenant: tenantId, name: "Bot Sale", price: 10, costPrice: 4, stock: 5 });
  await LocationStock.create({ tenant: tenantId, location: central._id, product: product._id, stock: 5 });
});

const centralStock = async () =>
  (await LocationStock.findOne({ tenant: tenantId, location: central._id, product: product._id }).lean()).stock;

describe("WhatsApp sale stock (KAN-32)", () => {
  it("takes the quantity from the central deposit inside the transaction", async () => {
    const session = await mongoose.startSession();
    session.startTransaction();
    await takeSaleStockFromCentral({ tenantId, productId: product._id, quantity: 2, session });
    await session.commitTransaction();
    session.endSession();
    expect(await centralStock()).toBe(3);
  });

  it("rolls back the deposit when the transaction aborts", async () => {
    const session = await mongoose.startSession();
    session.startTransaction();
    await takeSaleStockFromCentral({ tenantId, productId: product._id, quantity: 2, session });
    await session.abortTransaction();
    session.endSession();
    expect(await centralStock()).toBe(5);
  });

  it("refuses a sale the central deposit cannot cover", async () => {
    const session = await mongoose.startSession();
    session.startTransaction();
    await expect(
      takeSaleStockFromCentral({ tenantId, productId: product._id, quantity: 9, session }),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_LOCATION_STOCK" });
    await session.abortTransaction();
    session.endSession();
    expect(await centralStock()).toBe(5);
  });
});
