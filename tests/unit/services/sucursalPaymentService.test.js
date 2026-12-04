const { resolveSucursalPayment } = require("../../../src/services/sucursalPaymentService");

describe("resolveSucursalPayment", () => {
  it("is Pendiente with no method when no payment is sent", () => {
    expect(resolveSucursalPayment({ totalAmount: 100, paymentMethod: "cash", paymentSplits: [] })).toEqual({
      paymentStatus: "Pendiente",
      paymentMethod: "cash",
      paymentSplits: [],
    });
  });

  it("is Pagado when the splits cover the total, with the splits trimmed and rounded", () => {
    const result = resolveSucursalPayment({
      totalAmount: 100,
      paymentMethod: "",
      paymentSplits: [{ method: " cash ", amount: 60.004 }, { method: "transfer", amount: 39.996 }],
    });
    expect(result.paymentStatus).toBe("Pagado");
    expect(result.paymentMethod).toBe("cash");
    expect(result.paymentSplits).toEqual([
      { method: "cash", amount: 60 },
      { method: "transfer", amount: 40 },
    ]);
  });

  it("rejects a partial payment", () => {
    expect(() => resolveSucursalPayment({ totalAmount: 100, paymentSplits: [{ method: "cash", amount: 40 }] })).toThrow(
      expect.objectContaining({ code: "PAYMENT_INCOMPLETE" }),
    );
  });

  it("rejects a payment above the total", () => {
    expect(() => resolveSucursalPayment({ totalAmount: 100, paymentSplits: [{ method: "cash", amount: 150 }] })).toThrow(
      expect.objectContaining({ code: "PAYMENT_EXCEEDS_TOTAL" }),
    );
  });

  it("rejects a split without method or with a non-positive amount", () => {
    expect(() => resolveSucursalPayment({ totalAmount: 100, paymentSplits: [{ amount: 100 }] })).toThrow(
      expect.objectContaining({ code: "INVALID_PAYMENT_SPLIT" }),
    );
    expect(() => resolveSucursalPayment({ totalAmount: 100, paymentSplits: [{ method: "cash", amount: 0 }] })).toThrow(
      expect.objectContaining({ code: "INVALID_PAYMENT_SPLIT" }),
    );
  });
});
