const Combo = require("../models/combo.model");
const { Product } = require("../models/product.model");
const { sendError, handleServerError } = require("../utils/http");

const validationError = (res, message) =>
  sendError(res, { status: 400, code: "VALIDATION_ERROR", message });

// Returns an error message, or null when the components are valid for this tenant.
const checkComponents = async (tenant, components) => {
  if (!Array.isArray(components) || components.length < 2) {
    return "Un combo necesita al menos dos productos.";
  }
  if (components.some((c) => !Number.isInteger(c?.quantity) || c.quantity < 1)) {
    return "Las cantidades del combo deben ser enteras y mayores a cero.";
  }
  const ids = components.map((c) => String(c?.productId || ""));
  if (new Set(ids).size !== ids.length) {
    return "Un producto no puede repetirse dentro del combo.";
  }
  const products = await Product.find(
    { _id: { $in: ids }, tenant, isActive: true },
    { _id: 1, presentations: 1 },
  ).lean();
  if (products.length !== ids.length) {
    return "Todos los productos del combo deben existir y estar activos.";
  }
  const productsById = new Map(products.map((p) => [String(p._id), p]));
  for (const component of components) {
    if (!component.presentationId) continue;
    const product = productsById.get(String(component.productId));
    const presentation = (product.presentations || []).find(
      (p) => String(p._id) === String(component.presentationId) && p.isActive !== false,
    );
    if (!presentation) return "La presentación elegida no pertenece al producto del combo.";
  }
  return null;
};

const parseInput = (body) => {
  const name = body.name?.toString().trim();
  const price = Number(body.price);
  const components = Array.isArray(body.components)
    ? body.components.map((c) => ({
        productId: c?.productId,
        presentationId: c?.presentationId || null,
        quantity: Number(c?.quantity),
      }))
    : body.components;
  return { name, price, components };
};

exports.listCombos = async (req, res) => {
  try {
    const combos = await Combo.find({ tenant: req.user.tenant, isActive: true })
      .sort({ name: 1 })
      .lean();
    return res.json(combos);
  } catch (error) {
    return handleServerError(res, error, "Error al listar combos");
  }
};

exports.createCombo = async (req, res) => {
  try {
    const { name, price, components } = parseInput(req.body);
    if (!name || !Number.isFinite(price) || price < 0) {
      return validationError(res, "Nombre y precio válido requeridos.");
    }
    const error = await checkComponents(req.user.tenant, components);
    if (error) return validationError(res, error);

    const combo = await Combo.create({ tenant: req.user.tenant, name, price, components });
    return res.status(201).json(combo);
  } catch (error) {
    return handleServerError(res, error, "Error al crear combo");
  }
};

exports.updateCombo = async (req, res) => {
  try {
    const combo = await Combo.findOne({ _id: req.params.id, tenant: req.user.tenant, isActive: true });
    if (!combo) {
      return sendError(res, { status: 404, code: "COMBO_NOT_FOUND", message: "Combo no encontrado." });
    }
    const { name, price, components } = parseInput({ ...combo.toObject(), ...req.body });
    if (!name || !Number.isFinite(price) || price < 0) {
      return validationError(res, "Nombre y precio válido requeridos.");
    }
    const error = await checkComponents(req.user.tenant, components);
    if (error) return validationError(res, error);

    Object.assign(combo, { name, price, components });
    await combo.save();
    return res.json(combo);
  } catch (error) {
    return handleServerError(res, error, "Error al actualizar combo");
  }
};

// Soft delete: past sales keep their snapshot, so the combo is only hidden from new sales.
exports.deactivateCombo = async (req, res) => {
  try {
    const combo = await Combo.findOneAndUpdate(
      { _id: req.params.id, tenant: req.user.tenant, isActive: true },
      { isActive: false },
      { new: true },
    );
    if (!combo) {
      return sendError(res, { status: 404, code: "COMBO_NOT_FOUND", message: "Combo no encontrado." });
    }
    return res.json({ ok: true });
  } catch (error) {
    return handleServerError(res, error, "Error al desactivar combo");
  }
};
