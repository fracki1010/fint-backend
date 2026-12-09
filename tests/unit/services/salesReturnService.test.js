const {
  buildReturnLines,
  returnTotal,
  splitReturn,
  commissionAfterReturn,
} = require("../../../src/services/salesReturnService");

const P1 = "65a000000000000000000001";
const P2 = "65a000000000000000000002";

const order = {
  commission: 20,
  items: [
    { product: "Pelota", productId: P1, quantity: 3, price: 100, unitCostAtSale: 60 }, // margin 120
    { product: "Red", productId: P2, quantity: 2, price: 50, unitCostAtSale: 40 }, // margin 20
  ],
};

describe("buildReturnLines", () => {
  it("accepts quantities within what is left of each line", () => {
    const result = buildReturnLines(order, new Map([[P1, 1]]), [{ productId: P1, quantity: 2 }]);
    expect(result.error).toBeUndefined();
    expect(result.lines).toEqual([
      { product: "Pelota", productId: P1, presentationId: null, quantity: 2, price: 100, unitCostAtSale: 60 },
    ]);
  });

  it("rejects more units than remain after earlier returns", () => {
    const result = buildReturnLines(order, new Map([[P1, 2]]), [{ productId: P1, quantity: 2 }]);
    expect(result.error).toMatch(/Solo quedan 1/);
  });

  it("rejects zero, fractional and missing quantities", () => {
    const empty = new Map();
    expect(buildReturnLines(order, empty, [{ productId: P1, quantity: 0 }]).error).toBeDefined();
    expect(buildReturnLines(order, empty, [{ productId: P1, quantity: 1.5 }]).error).toBeDefined();
    expect(buildReturnLines(order, empty, [{ productId: P1 }]).error).toBeDefined();
  });

  it("rejects products that are not part of the sale", () => {
    const unknown = "65a000000000000000000009";
    expect(buildReturnLines(order, new Map(), [{ productId: unknown, quantity: 1 }]).error).toBeDefined();
  });

  it("rejects the same product twice and an empty request", () => {
    expect(
      buildReturnLines(order, new Map(), [
        { productId: P1, quantity: 1 },
        { productId: P1, quantity: 1 },
      ]).error,
    ).toBeDefined();
    expect(buildReturnLines(order, new Map(), []).error).toBeDefined();
  });
});

describe("returnTotal", () => {
  it("values the lines at sale price", () => {
    expect(returnTotal([{ price: 100, quantity: 2 }, { price: 50, quantity: 1 }])).toBe(250);
  });
});

describe("splitReturn", () => {
  it("credits the whole return to debt when the client still owes at least that much", () => {
    // total 300, nothing paid: debt 300, return 100 reduces debt only
    expect(splitReturn({ orderTotal: 300, returnedAmount: 0, paidAmount: 0, amount: 100 })).toEqual({
      creditAmount: 100,
      refundAmount: 0,
    });
  });

  it("refunds the part of the return that exceeds the open debt", () => {
    // total 300, paid 250: debt 50, return 100 -> 50 credit, 50 cash back
    expect(splitReturn({ orderTotal: 300, returnedAmount: 0, paidAmount: 250, amount: 100 })).toEqual({
      creditAmount: 50,
      refundAmount: 50,
    });
  });

  it("refunds everything when the sale is fully paid", () => {
    expect(splitReturn({ orderTotal: 300, returnedAmount: 0, paidAmount: 300, amount: 120 })).toEqual({
      creditAmount: 0,
      refundAmount: 120,
    });
  });

  it("counts earlier returns against the debt", () => {
    // total 300, returned 100 earlier -> net 200, paid 0 -> debt 200; return 150 fully credited
    expect(splitReturn({ orderTotal: 300, returnedAmount: 100, paidAmount: 0, amount: 150 })).toEqual({
      creditAmount: 150,
      refundAmount: 0,
    });
  });
});

describe("commissionAfterReturn", () => {
  it("scales the commission by the margin still sold", () => {
    // sold margin 140; returned 2 x (100-60) = 80 -> remaining 60/140 of 20 = 8.57
    const lines = [{ productId: P1, quantity: 2 }];
    expect(commissionAfterReturn(order, new Map(), lines)).toBe(8.57);
  });

  it("gives zero commission when every unit is returned", () => {
    const lines = [
      { productId: P1, quantity: 3 },
      { productId: P2, quantity: 2 },
    ];
    expect(commissionAfterReturn(order, new Map(), lines)).toBe(0);
  });

  it("applies a second return to the commission already reduced, not to the original", () => {
    // stored commission 8.57 after a first return of 2 units; margin left before: 40 + 20 = 60
    // second return of 1 unit of P1 leaves 20 -> 8.57 x 20/60 = 2.86
    const stored = { ...order, commission: 8.57 };
    expect(commissionAfterReturn(stored, new Map([[P1, 2]]), [{ productId: P1, quantity: 1 }])).toBe(2.86);
  });

  it("returns zero when the sale had no margin to split", () => {
    const flat = {
      commission: 0,
      items: [{ productId: P1, price: 10, unitCostAtSale: 10, quantity: 1 }],
    };
    expect(commissionAfterReturn(flat, new Map(), [{ productId: P1, quantity: 1 }])).toBe(0);
  });
});
