/**
 * @fileoverview A unique-index rejection (E11000) on product create or update becomes a 409 that names the
 * clashing field. Other errors keep the generic server error path.
 */

const { sendDuplicateOrServerError } = require("../../../src/controllers/productController");

const makeRes = () => {
  const res = { locals: {}, statusCode: null, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  return res;
};

describe("sendDuplicateOrServerError", () => {
  it("maps a duplicate name to 409 PRODUCT_DUPLICATE", () => {
    const res = makeRes();
    sendDuplicateOrServerError(res, { code: 11000, keyPattern: { tenant: 1, name: 1 } }, "fallback");
    expect(res.statusCode).toBe(409);
    expect(res.body.error?.code ?? res.body.code).toBe("PRODUCT_DUPLICATE");
    expect(JSON.stringify(res.body)).toContain("Ya existe un producto con ese nombre");
  });

  it("names the SKU when the clash is on sku", () => {
    const res = makeRes();
    sendDuplicateOrServerError(res, { code: 11000, keyPattern: { tenant: 1, sku: 1 } }, "fallback");
    expect(res.statusCode).toBe(409);
    expect(JSON.stringify(res.body)).toContain("Ya existe un producto con ese SKU");
  });

  it("keeps the generic 500 for other errors", () => {
    const res = makeRes();
    sendDuplicateOrServerError(res, new Error("boom"), "Error al crear el producto");
    expect(res.statusCode).toBe(500);
  });
});
