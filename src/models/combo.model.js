const mongoose = require("mongoose");

// A fixed bundle sold as one line. It has no stock of its own: sales expand it into its components.
const comboSchema = new mongoose.Schema(
  {
    tenant: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
      index: true,
    },
    name: { type: String, required: true, trim: true },
    price: { type: Number, required: true, min: 0 },
    components: {
      type: [
        {
          productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
          // Optional: the product's presentation (e.g. a box) this component is sold as.
          presentationId: { type: mongoose.Schema.Types.ObjectId, default: null },
          quantity: { type: Number, required: true, min: 1, validate: Number.isInteger },
          _id: false,
        },
      ],
      validate: [(value) => value.length >= 2, "A combo needs at least two components"],
    },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true },
);

comboSchema.index({ tenant: 1, name: 1 });

module.exports = mongoose.model("Combo", comboSchema);
