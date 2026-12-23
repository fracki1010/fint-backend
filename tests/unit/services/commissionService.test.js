const { sellerCommission, toProductRates } = require("../../../src/services/commissionService");

describe("sellerCommission (margin based)", () => {
  it("is zero when the percent is zero or missing", () => {
    const items = [{ price: 100, unitCostAtSale: 50, quantity: 2 }];
    expect(sellerCommission(items, 0)).toBe(0);
    expect(sellerCommission(items, undefined)).toBe(0);
  });

  it("applies the percent to the margin, not to the price", () => {
    // margin 50 x 2 = 100; 10% = 10
    expect(sellerCommission([{ price: 100, unitCostAtSale: 50, quantity: 2 }], 10)).toBe(10);
  });

  it("floors each line at zero so a loss does not cut the other lines", () => {
    const items = [
      { price: 100, unitCostAtSale: 50, quantity: 1 }, // margin 50
      { price: 20, unitCostAtSale: 60, quantity: 1 }, // margin -40, floored to 0
    ];
    expect(sellerCommission(items, 10)).toBe(5);
  });

  it("is zero for a sale entirely below cost", () => {
    expect(sellerCommission([{ price: 10, unitCostAtSale: 30, quantity: 3 }], 50)).toBe(0);
  });

  it("rounds to cents", () => {
    // margin 1 x 1 = 1; 33% = 0.33
    expect(sellerCommission([{ price: 11, unitCostAtSale: 10, quantity: 1 }], 33)).toBe(0.33);
  });

  it("keeps fractional quantities exact before rounding to cents", () => {
    // margin 0.5 x 50 = 25 margin; 10% = 2.5, not 2.4 or 2.6
    expect(sellerCommission([{ price: 100, unitCostAtSale: 50, quantity: 0.5 }], 10)).toBe(2.5);
  });

  it("treats a missing cost as zero", () => {
    expect(sellerCommission([{ price: 100, quantity: 1 }], 10)).toBe(10);
  });

  it("uses the product's own percent for its lines and the general percent for the rest", () => {
    const items = [
      { productId: "p1", price: 100, unitCostAtSale: 50, quantity: 2 }, // margin 100 at 20% = 20
      { productId: "p2", price: 100, unitCostAtSale: 50, quantity: 2 }, // margin 100 at general 10% = 10
    ];
    const rates = toProductRates([{ product: "p1", percent: 20 }]);
    expect(sellerCommission(items, 10, rates)).toBe(30);
  });

  it("honours an explicit zero override even when the general percent is set", () => {
    const items = [{ productId: "p1", price: 100, unitCostAtSale: 50, quantity: 2 }];
    const rates = toProductRates([{ product: "p1", percent: 0 }]);
    expect(sellerCommission(items, 10, rates)).toBe(0);
  });
});
