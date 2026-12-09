const mongoose = require("mongoose");

const UNIT_OPTIONS = [
  "unidad",
  "caja",
  "paquete",
  "bolsa",
  "botella",
  "kg",
  "g",
  "litro",
  "ml",
  "metro",
];

const presentationSchema = new mongoose.Schema(
  {
    sku: { type: String },
    barcode: { type: String },
    name: { type: String, required: true },
    unitOfMeasure: { type: String, enum: UNIT_OPTIONS, default: "unidad" },
    price: { type: Number, min: 0 },
    cost: { type: Number, min: 0 },
    equivalentQty: { type: Number, default: 1, min: 0.001 },
    isActive: { type: Boolean, default: true },
    priceTiers: {
      retail: { type: Number, min: 0, default: null },
      wholesale: { type: Number, min: 0, default: null },
      distributor: { type: Number, min: 0, default: null },
      premium: { type: Number, min: 0, default: null },
      especial: { type: Number, min: 0, default: null },
    },
  },
  { _id: true, timestamps: false },
);

const productSchema = new mongoose.Schema(
  {
    tenant: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      index: true,
      required: true,
    },
    sku: { type: String },
    barcode: { type: String },
    name: { type: String, required: true },
    description: { type: String },
    price: { type: Number, default: 0 }, // Precio de venta sugerido (0 si se define en presentaciones)
    costPrice: { type: Number }, // Costo de compra
    stock: { type: Number, default: 0 },
    minStock: { type: Number, default: 0 }, // Para alertas de escasez
    category: { type: String },
    categories: [{ type: String }],
    // Family of products that differ by flavor or variant (e.g. "Creatina 300 g"). Each flavor keeps its own stock.
    group: { type: String, trim: true },
    unitOfMeasure: { type: String, enum: UNIT_OPTIONS, default: "unidad" },
    type: {
      type: String,
      enum: ["raw_material", "finished", "both"],
      default: "both",
    },
    purchaseUnit: { type: String, enum: UNIT_OPTIONS, default: "unidad" },
    purchaseEquivalentQty: { type: Number, default: 1, min: 0.001 },
    costLocked: { type: Boolean, default: false },
    presentations: { type: [presentationSchema], default: [] },
    defaultPresentationId: { type: String, default: null },
    // Price tiers for different client types (retail, wholesale, distributor)
    priceTiers: {
      retail: { type: Number, min: 0, default: null },
      wholesale: { type: Number, min: 0, default: null },
      distributor: { type: Number, min: 0, default: null },
      premium: { type: Number, min: 0, default: null },
      especial: { type: Number, min: 0, default: null },
    },
    isActive: { type: Boolean, default: true },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

productSchema.index(
  { tenant: 1, name: 1 },
  {
    unique: true,
    partialFilterExpression: { isActive: { $ne: false } },
  },
);
// Only active products hold a SKU or barcode: a deactivated product frees them for a new product.
// New index names: the old ones (tenant_1_sku_1, tenant_1_barcode_1) must be dropped in each database
// so the old unique constraint does not keep blocking reuse.
productSchema.index(
  { tenant: 1, sku: 1 },
  {
    name: "tenant_1_sku_active_unique",
    unique: true,
    partialFilterExpression: {
      sku: { $type: "string" },
      isActive: { $ne: false },
    },
  },
);
productSchema.index(
  { tenant: 1, barcode: 1 },
  {
    name: "tenant_1_barcode_active_unique",
    unique: true,
    partialFilterExpression: {
      barcode: { $type: "string" },
      isActive: { $ne: false },
    },
  },
);

module.exports = {
  Product: mongoose.model("Product", productSchema),
  UNIT_OPTIONS,
};
