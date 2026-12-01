/**
 * @fileoverview A sale made from a sucursal takes stock from that location and from the tenant
 * total, and gives it back on revert. Runs against a real replica set (transactions need one).
 */

const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const Location = require("../../src/models/location.model");
const LocationStock = require("../../src/models/locationStock.model");
const StockMovement = require("../../src/models/stockMovement.model");
const { Product } = require("../../src/models/product.model");
const { applyStockForOrder, revertStockForOrder } = require("../../src/controllers/orderController");

let replSet;
const tenant = new mongoose.Types.ObjectId();
let branch;
let product;

const branchStock = async () =>
  (await LocationStock.findOne({ location: branch._id, product: product._id }).lean())?.stock ?? 0;

const orderFor = (quantity) => ({
  _id: new mongoose.Types.ObjectId(),
  location: branch._id,
  items: [{ productId: product._id, product: product.name, quantity }],
});

const inTransaction = async (fn) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } finally {
    session.endSession();
  }
};

describe("sales from a sucursal", () => {
  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replSet.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    if (replSet) await replSet.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      Location.deleteMany({}),
      LocationStock.deleteMany({}),
      Product.deleteMany({}),
      StockMovement.deleteMany({}),
    ]);

    branch = await Location.create({ tenant, name: "Sucursal Norte", kind: "sucursal" });
    product = await Product.create({ tenant, name: "Agua", stock: 10, price: 100, costPrice: 50 });
    await LocationStock.create({ tenant, location: branch._id, product: product._id, stock: 5 });
  });

  it("takes the sold quantity from the branch and from the tenant total", async () => {
    const order = orderFor(3);
    await inTransaction((session) => applyStockForOrder(order, session, "Venta", "Dashboard", tenant));

    expect(await branchStock()).toBe(2);
    expect((await Product.findById(product._id).lean()).stock).toBe(7);
  });

  it("rejects the sale and changes nothing when the branch lacks stock", async () => {
    const order = orderFor(6);

    await expect(
      inTransaction((session) => applyStockForOrder(order, session, "Venta", "Dashboard", tenant)),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_STOCK" });

    expect(await branchStock()).toBe(5);
    expect((await Product.findById(product._id).lean()).stock).toBe(10);
  });

  it("gives the stock back to the branch when the sale is reverted", async () => {
    const order = orderFor(3);
    await inTransaction((session) => applyStockForOrder(order, session, "Venta", "Dashboard", tenant));
    await inTransaction((session) => revertStockForOrder(order, session, "Dashboard", tenant));

    expect(await branchStock()).toBe(5);
    expect((await Product.findById(product._id).lean()).stock).toBe(10);
  });
});
