/**
 * @fileoverview Paged place stock returns the product id, not the place stock row id.
 * The product screen opens with productId, so a row carrying the wrong id returns 404.
 */

const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const Location = require("../../src/models/location.model");
const LocationStock = require("../../src/models/locationStock.model");
const { Product } = require("../../src/models/product.model");
const { getLocationStock } = require("../../src/controllers/locationController");

let replSet;

describe("place stock rows carry the product id", () => {
  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
    await mongoose.connect(replSet.getUri());
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await replSet.stop();
  });

  it("returns the product _id for each paged item", async () => {
    const tenant = new mongoose.Types.ObjectId();
    const location = await Location.create({ tenant, name: "Sucursal", kind: "sucursal", isActive: true });
    const product = await Product.create({ tenant, name: "Kene-L", stock: 12, price: 100, unitOfMeasure: "kg" });
    await LocationStock.create({ tenant, location: location._id, product: product._id, stock: 12 });

    const req = {
      user: { tenant: String(tenant), role: "admin" },
      params: { id: String(location._id) },
      query: { page: "1", limit: "25" },
    };
    let body;
    const res = {
      json: (payload) => {
        body = payload;
      },
      status() {
        return this;
      },
    };

    await getLocationStock(req, res);

    expect(body.items).toHaveLength(1);
    expect(String(body.items[0].productId)).toBe(String(product._id));
    expect(body.items[0].name).toBe("Kene-L");
    expect(body.items[0].stock).toBe(12);
  });
});
