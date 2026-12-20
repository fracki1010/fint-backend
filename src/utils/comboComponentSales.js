// Sales reports count a combo sale through its components: each component product gets
// quantity = component.quantity * line.quantity. Revenue and cost stay on the combo line,
// so component rows carry volume only. shortcut: component revenue/cost not split, upgrade if per-product margin of combos is needed.

// Pipeline stages that yield one document per component of each combo line in the matched orders.
const comboComponentStages = (match) => [
  { $match: match },
  { $unwind: "$items" },
  { $match: { "items.comboId": { $ne: null } } },
  { $unwind: "$items.components" },
];

// Sold quantity of one component line; use inside $group accumulators.
const COMPONENT_QUANTITY = { $multiply: ["$items.components.quantity", "$items.quantity"] };

// Adds rows that share a product key together, summing every numeric field except _id.
const mergeSalesRows = (rows) => {
  const byKey = new Map();
  for (const row of rows) {
    const key = String(row._id);
    const current = byKey.get(key);
    if (!current) {
      byKey.set(key, { ...row });
      continue;
    }
    for (const [field, value] of Object.entries(row)) {
      if (field === "_id" || typeof value !== "number") continue;
      current[field] = (current[field] || 0) + value;
    }
  }
  return [...byKey.values()];
};

module.exports = { comboComponentStages, COMPONENT_QUANTITY, mergeSalesRows };
