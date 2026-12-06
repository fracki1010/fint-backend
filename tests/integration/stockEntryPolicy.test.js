/**
 * @fileoverview With the "Proveedores y Compras" complement, stock can only rise through purchases.
 * Manual increases (stock movements ENTRADA/AJUSTE, deposit loads, product stock on create/edit) are refused,
 * while decreases such as MERMA or a lower count stay allowed.
 */

const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const Tenant = require("../../src/models/tenant.model");
const { Product } = require("../../src/models/product.model");
const {
  purchasesOwnStock,
  refuseStockEntry,
  refuseStockEntryMovement,
  STOCK_ENTRY_CODE,
} = require("../../src/services/stockEntryPolicy");
const productController = require("../../src/controllers/productController");

let replSet;

const fakeRes = () => ({
  statusCode: 200,
  body: undefined,
  locals: {},
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
});

const runGuard = async (guard, req) => {
  const res = fakeRes();
  let nextCalled = false;
  await new Promise((resolve) => {
    guard(req, res, (err) => {
      if (err) throw err;
      nextCalled = true;
      resolve();
    });
    // A refused request never calls next; give the guard a tick to answer.
    setTimeout(resolve, 50);
  });
  return { res, nextCalled };
};

describe("stock entry only from purchases", () => {
  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replSet.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await replSet.stop();
  });

  const makeTenant = (fields) => Tenant.create({ name: `T-${new mongoose.Types.ObjectId()}`, ...fields });

  it("is off without the complement and on with it", async () => {
    const plain = await makeTenant({ complements: [] });
    const withPurchases = await makeTenant({ complements: ["proveedores"] });

    expect(await purchasesOwnStock(plain._id)).toBe(false);
    expect(await purchasesOwnStock(withPurchases._id)).toBe(true);
    expect(await purchasesOwnStock(undefined)).toBe(false);
  });

  it("refuses increasing stock movements and lets decreases through", async () => {
    const tenant = await makeTenant({ complements: ["proveedores"] });
    const user = { tenant: tenant._id };

    const entry = await runGuard(refuseStockEntryMovement, { user, body: { type: "ENTRADA" } });
    expect(entry.nextCalled).toBe(false);
    expect(entry.res.statusCode).toBe(403);
    expect(entry.res.body.error.code).toBe(STOCK_ENTRY_CODE);

    const adjust = await runGuard(refuseStockEntryMovement, { user, body: { type: "AJUSTE" } });
    expect(adjust.res.statusCode).toBe(403);

    const merma = await runGuard(refuseStockEntryMovement, { user, body: { type: "MERMA" } });
    expect(merma.nextCalled).toBe(true);

    const salida = await runGuard(refuseStockEntryMovement, { user, body: { type: "SALIDA" } });
    expect(salida.nextCalled).toBe(true);
  });

  it("lets every stock movement through when the complement is off", async () => {
    const tenant = await makeTenant({ complements: [] });
    const result = await runGuard(refuseStockEntryMovement, {
      user: { tenant: tenant._id },
      body: { type: "ENTRADA" },
    });
    expect(result.nextCalled).toBe(true);
  });

  it("refuses a deposit load for the tenant", async () => {
    const tenant = await makeTenant({ complements: ["proveedores"] });
    const result = await runGuard(refuseStockEntry, { user: { tenant: tenant._id } });
    expect(result.res.statusCode).toBe(403);
  });

  it("refuses creating a product with initial stock and writes nothing", async () => {
    const tenant = await makeTenant({ complements: ["proveedores"] });
    const tenantId = tenant._id;
    const req = {
      user: { tenant: tenantId, _id: new mongoose.Types.ObjectId() },
      body: { name: "Harina", price: 10, stock: 5 },
    };
    const res = fakeRes();

    await productController.createProduct(req, res);

    expect(res.statusCode).toBe(403);
    expect(res.body.error.code).toBe(STOCK_ENTRY_CODE);
    expect(await Product.countDocuments({ tenant: tenantId, name: "Harina" })).toBe(0);
  });

  it("refuses raising a product's stock on edit", async () => {
    const tenant = await makeTenant({ complements: ["proveedores"] });
    const tenantId = tenant._id;
    const product = await Product.create({ tenant: tenantId, name: "Azucar", price: 5, stock: 2 });
    const req = {
      user: { tenant: tenantId, _id: new mongoose.Types.ObjectId() },
      params: { id: String(product._id) },
      body: { stock: 10 },
    };
    const res = fakeRes();

    await productController.updateProduct(req, res);

    expect(res.statusCode).toBe(403);
    const reloaded = await Product.findById(product._id).lean();
    expect(reloaded.stock).toBe(2);
  });
});
