// Sales commission for a seller, calculated on margin (price minus unit cost at sale).
// Each line floors at zero, so a line sold below cost never reduces the other lines.
// A line uses the seller's commission for its product when one is set, otherwise the general percent.
const roundMoney = (value) => Math.round(value * 100) / 100;

// Builds productId -> percent from the stored productCommissions list.
const toProductRates = (entries) =>
  new Map((entries || []).map((entry) => [String(entry.product), Number(entry.percent)]));

const sellerCommission = (items, percent, productRates = new Map()) => {
  const generalRate = Number(percent) || 0;

  const weighted = (items || []).reduce((sum, item) => {
    const lineMargin =
      (Number(item.price) - Number(item.unitCostAtSale || 0)) * Number(item.quantity);
    const override = item.productId ? productRates.get(String(item.productId)) : undefined;
    const rate = override ?? generalRate;
    return sum + Math.max(0, lineMargin) * rate;
  }, 0);

  return roundMoney(weighted / 100);
};

module.exports = { sellerCommission, toProductRates };
