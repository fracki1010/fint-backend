const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    tenant: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
      index: true,
    },
    fullName: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    passwordHash: {
      type: String,
      required: true,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    // Set for users tied to one gym or branch. Empty means the user sees every location.
    location: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Location",
      default: null,
    },
    role: {
      type: String,
      enum: ["admin", "ventas", "deposito", "contabilidad", "lectura", "sucursal"],
      default: "admin",
    },
    // Percent of the margin on the sales this user makes (sucursal sellers). Set by admins.
    commissionPercent: {
      type: Number,
      default: 0,
      min: 0,
      max: 100,
    },
    // Per-product commission. Products not listed here use commissionPercent.
    productCommissions: {
      type: [
        {
          _id: false,
          product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
          percent: { type: Number, required: true, min: 0, max: 100 },
        },
      ],
      default: [],
    },
    isSuperAdmin: {
      type: Boolean,
      default: false,
    },
    lastLoginAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true },
);

module.exports = mongoose.model("User", userSchema);
