// Sales commission for a seller, calculated on margin (price minus unit cost at sale).
// Each line floors at zero, so a line sold below cost never reduces the other lines.
const roundMoney = (value) => Math.round(value * 100) / 100;

const sellerCommission = (items, percent) => {
  const rate = Number(percent) || 0;
  if (rate <= 0) return 0;

  const margin = (items || []).reduce((sum, item) => {
    const lineMargin =
      (Number(item.price) - Number(item.unitCostAtSale || 0)) * Number(item.quantity);
    return sum + Math.max(0, lineMargin);
  }, 0);

  return roundMoney((margin * rate) / 100);
};

module.exports = { sellerCommission };
