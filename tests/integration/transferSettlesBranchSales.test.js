/**
 * @fileoverview Transfers from a sucursal back to a deposit settle the sales made there: paid marks the
 * pending sales as paid, not paid takes the returned units out of them, oldest first. Stock moves once.
 * Runs against a real replica set (transactions need one).
 */

const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const Location = require("../../src/models/location.model");
const LocationStock = require("../../src/models/locationStock.model");
const StockMovement = require("../../src/models/stockMovement.model");
const Order = require("../../src/models/order.model");
const { Product } = require("../../src/models/product.model");
const { transferStock } = require("../../src/services/stockLocationService");

let replSet;
const tenant = new mongoose.Types.ObjectId();
const client = new mongoose.Types.ObjectId();
let deposit;
let branch;
let product;

const stockAt = async (location) =>
  (await LocationStock.findOne({ location: location._id, product: product._id }).lean())?.stock ?? 0;

const createSale = async ({ quantity, price = 100, createdAt, location = branch, productRef = product, paymentStatus = "Pendiente" }) => {
  const order = await Order.create({
    tenant,
    client,
    location: location._id,
    items: [{ product: productRef.name, productId: productRef._id, quantity, price }],
    totalAmount: quantity * price,
    salesStatus: "Confirmada",
    paymentStatus,
  });
  await Order.updateOne({ _id: order._id }, { $set: { createdAt } });
  return order._id;
};

const reload = (id) => Order.findById(id).lean();

describe("transfer from a sucursal settles its pending sales", () => {
  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replSet.getUri());
    await Order.init().catch(() => {});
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
      Order.deleteMany({}),
    ]);

    deposit = await Location.create({ tenant, name: "Depósito central", kind: "deposito" });
    branch = await Location.create({ tenant, name: "Gimnasio Norte", kind: "sucursal" });
    product = await Product.create({ tenant, name: "Proteína", stock: 15, price: 100, costPrice: 50 });
    await LocationStock.create({ tenant, location: deposit._id, product: product._id, stock: 10 });
    await LocationStock.create({ tenant, location: branch._id, product: product._id, stock: 5 });
  });

  const returnToDeposit = (quantity, extra = {}) =>
    transferStock({
      tenantId: tenant,
      fromLocationId: branch._id,
      toLocationId: deposit._id,
      productId: product._id,
      quantity,
      ...extra,
    });

  it("moves stock back to the deposit and keeps the tenant total", async () => {
    await returnToDeposit(3, { paid: true, paymentMethod: "cash" });

    expect(await stockAt(branch)).toBe(2);
    expect(await stockAt(deposit)).toBe(13);
    expect((await Product.findById(product._id).lean()).stock).toBe(15);
  });

  it("rejects a return that does not say whether it was paid", async () => {
    await expect(returnToDeposit(1)).rejects.toMatchObject({ code: "PAYMENT_ANSWER_REQUIRED" });
    await expect(returnToDeposit(1, { paid: true })).rejects.toMatchObject({ code: "PAYMENT_ANSWER_REQUIRED" });
    expect(await stockAt(branch)).toBe(5);
  });

  it("paid: marks every pending sale with the product as paid with the method given", async () => {
    const first = await createSale({ quantity: 2, createdAt: new Date("2026-01-01") });
    const second = await createSale({ quantity: 1, createdAt: new Date("2026-01-02") });
    const otherProduct = await Product.create({ tenant, name: "Creatina", stock: 4, price: 50, costPrice: 20 });
    const unrelated = await createSale({ quantity: 1, createdAt: new Date("2026-01-03"), productRef: otherProduct });
    const elsewhere = await createSale({ quantity: 1, createdAt: new Date("2026-01-04"), location: deposit });

    await returnToDeposit(3, { paid: true, paymentMethod: "transfer" });

    expect((await reload(first)).paymentStatus).toBe("Pagado");
    expect((await reload(first)).paymentMethod).toBe("transfer");
    expect((await reload(second)).paymentStatus).toBe("Pagado");
    expect((await reload(unrelated)).paymentStatus).toBe("Pendiente");
    expect((await reload(elsewhere)).paymentStatus).toBe("Pendiente");
  });

  it("not paid: takes the returned units out of the pending sales, oldest first", async () => {
    const older = await createSale({ quantity: 2, price: 100, createdAt: new Date("2026-01-01") });
    const newer = await createSale({ quantity: 4, price: 100, createdAt: new Date("2026-01-02") });

    await returnToDeposit(3, { paid: false });

    const a = await reload(older);
    expect(a.salesStatus).toBe("Cancelada");
    expect(a.items).toHaveLength(0);
    expect(a.totalAmount).toBe(0);

    const b = await reload(newer);
    expect(b.salesStatus).toBe("Confirmada");
    expect(b.items[0].quantity).toBe(3);
    expect(b.totalAmount).toBe(300);
    expect(b.paymentStatus).toBe("Pendiente");
  });

  it("not paid: does not touch stock a second time", async () => {
    await createSale({ quantity: 5, createdAt: new Date("2026-01-01") });

    await returnToDeposit(2, { paid: false });

    expect(await stockAt(branch)).toBe(3);
    expect(await stockAt(deposit)).toBe(12);
  });

  it("deposit to sucursal does not ask whether anything was paid", async () => {
    await transferStock({
      tenantId: tenant,
      fromLocationId: deposit._id,
      toLocationId: branch._id,
      productId: product._id,
      quantity: 2,
    });

    expect(await stockAt(branch)).toBe(7);
    expect(await stockAt(deposit)).toBe(8);
  });
});
