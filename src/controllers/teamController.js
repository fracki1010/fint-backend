const bcrypt = require("bcryptjs");
const crypto = require("crypto");

const User = require("../models/user.model");
const Location = require("../models/location.model");
const Setting = require("../models/setting.model");
const { Product } = require("../models/product.model");
const { unusablePasswordHash } = require("../services/invitationService");
const { sendEmail, buildMemberWelcomeEmail } = require("../services/emailService");
const { logError } = require("../utils/logger");
const { sendError, handleServerError } = require("../utils/http");

// Empty locationId means "sees every location". Admins always see every location.
const resolveMemberLocation = async (tenantId, locationId, role) => {
  if (!locationId && role === "sucursal") {
    return { error: "Un usuario de sucursal debe tener un lugar asignado." };
  }
  if (!locationId) return { location: null };
  if (role === "admin") {
    return { error: "Un administrador ve todos los lugares: no se le asigna uno." };
  }
  const place = await Location.findOne({ _id: locationId, tenant: tenantId, isActive: true }).lean();
  if (!place) return { error: "Lugar no encontrado." };
  return { location: place._id };
};

// Every role a team member can hold. Missing one here silently downgrades it to "lectura".
const VALID_ROLES = ["admin", "ventas", "deposito", "contabilidad", "lectura", "sucursal"];

const ROLE_LABELS = {
  sucursal: "Sucursal",
  admin: "Administrador",
  ventas: "Ventas",
  deposito: "Depósito",
  contabilidad: "Contabilidad",
  lectura: "Solo lectura",
};

const OBJECT_ID = /^[a-f\d]{24}$/i;

// Replaces the whole per-product list. Each product must belong to the tenant and appear once.
const resolveProductCommissions = async (tenantId, raw) => {
  if (!Array.isArray(raw)) return { error: "Las comisiones por producto deben ser una lista." };

  const entries = [];
  for (const item of raw) {
    const percent = Number(item?.percent);
    if (!OBJECT_ID.test(String(item?.productId ?? "")) || !Number.isFinite(percent) || percent < 0 || percent > 100) {
      return { error: "Cada comisión por producto necesita un producto válido y un porcentaje entre 0 y 100." };
    }
    entries.push({ product: item.productId, percent });
  }

  const ids = new Set(entries.map((entry) => String(entry.product)));
  if (ids.size !== entries.length) return { error: "Un producto no puede tener dos comisiones." };

  if (entries.length > 0) {
    const found = await Product.countDocuments({ _id: { $in: [...ids] }, tenant: tenantId });
    if (found !== ids.size) return { error: "Hay productos que no pertenecen a tu empresa." };
  }

  return { entries };
};

const toPublicUser = (u) => ({
  _id: u._id,
  fullName: u.fullName,
  email: u.email,
  role: u.role,
  roleLabel: ROLE_LABELS[u.role] || u.role,
  commissionPercent: u.commissionPercent ?? 0,
  productCommissions: (u.productCommissions ?? []).map((entry) => ({
    productId: String(entry.product),
    percent: entry.percent,
  })),
  isActive: u.isActive,
  location: u.location ?? null,
  lastLoginAt: u.lastLoginAt,
  createdAt: u.createdAt,
});

exports.getTeam = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const members = await User.find({ tenant: tenantId })
      .select("-passwordHash")
      .sort({ createdAt: 1 });

    return res.json(members.map(toPublicUser));
  } catch (error) {
    return handleServerError(res, error, "Error al obtener equipo");
  }
};

exports.createTeamMember = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const { fullName, email, password, role } = req.body;

    const cleanEmail = email?.toString().trim().toLowerCase();
    const cleanName = fullName?.toString().trim();
    const cleanPassword = password?.toString();

    // With withInvitation the person sets their own password from the link, so none is needed here.
    // With passwordType "auto" the server generates the password and emails it to the member.
    const withInvitation = req.body.withInvitation === true;
    const autoPassword = !withInvitation && req.body.passwordType === "auto";
    if (!cleanName || !cleanEmail || (!withInvitation && !autoPassword && (!cleanPassword || cleanPassword.length < 6))) {
      return sendError(res, {
        status: 400,
        code: "VALIDATION_ERROR",
        message: "Nombre, email y contraseña (mín. 6 caracteres) son requeridos.",
      });
    }

    const validRoles = VALID_ROLES;
    const cleanRole = validRoles.includes(role) ? role : "lectura";

    const existing = await User.findOne({ email: cleanEmail });
    if (existing) {
      return sendError(res, {
        status: 409,
        code: "EMAIL_ALREADY_EXISTS",
        message: "Ya existe un usuario con ese email.",
      });
    }

    const placement = await resolveMemberLocation(tenantId, req.body.locationId, cleanRole);
    if (placement.error) {
      return sendError(res, { status: 400, code: "INVALID_LOCATION", message: placement.error });
    }

    const tempPassword = autoPassword ? crypto.randomBytes(9).toString("base64url") : null;
    const passwordHash = withInvitation
      ? await unusablePasswordHash()
      : await bcrypt.hash(tempPassword || cleanPassword, 10);
    const member = await User.create({
      tenant: tenantId,
      fullName: cleanName,
      email: cleanEmail,
      passwordHash,
      role: cleanRole,
      location: placement.location,
      isSuperAdmin: false,
    });

    // Best-effort: the member exists even if the mail fails. The admin can then set a password.
    let emailSent = false;
    if (tempPassword) {
      try {
        const settings = await Setting.findOne({ tenant: tenantId }).select("storeName").lean();
        const { subject, html, text } = buildMemberWelcomeEmail({
          businessName: settings?.storeName || "Fint Suite",
          memberName: cleanName,
          email: cleanEmail,
          roleLabel: cleanRole,
          tempPassword,
          loginUrl: process.env.FRONTEND_URL || "",
        });
        await sendEmail({ to: cleanEmail, subject, html, text });
        emailSent = true;
      } catch (error) {
        logError("team_member_welcome_email_failed", { email: cleanEmail, error: error.message });
      }
    }

    return res.status(201).json({ ...toPublicUser(member), emailSent });
  } catch (error) {
    return handleServerError(res, error, "Error al crear miembro del equipo");
  }
};

exports.updateTeamMember = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const member = await User.findOne({ _id: req.params.id, tenant: tenantId });

    if (!member) {
      return sendError(res, { status: 404, code: "USER_NOT_FOUND", message: "Usuario no encontrado" });
    }

    // Prevent editing your own role/status
    if (member._id.toString() === req.user._id.toString()) {
      return sendError(res, {
        status: 400,
        code: "SELF_EDIT",
        message: "No podés editar tu propio rol o estado.",
      });
    }

    const validRoles = VALID_ROLES;

    if (req.body.fullName) member.fullName = req.body.fullName.trim();
    if (req.body.role && validRoles.includes(req.body.role)) member.role = req.body.role;

    if (req.body.locationId !== undefined || req.body.role !== undefined) {
      const requestedLocation =
        req.body.locationId !== undefined ? req.body.locationId : member.location;
      const placement = await resolveMemberLocation(tenantId, requestedLocation, member.role);
      if (placement.error) {
        return sendError(res, { status: 400, code: "INVALID_LOCATION", message: placement.error });
      }
      member.location = placement.location;
    }
    if (req.body.commissionPercent !== undefined) {
      const percent = Number(req.body.commissionPercent);
      if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
        return sendError(res, { status: 400, code: "INVALID_COMMISSION", message: "El porcentaje debe estar entre 0 y 100." });
      }
      member.commissionPercent = percent;
    }
    if (req.body.productCommissions !== undefined) {
      const result = await resolveProductCommissions(tenantId, req.body.productCommissions);
      if (result.error) {
        return sendError(res, { status: 400, code: "INVALID_PRODUCT_COMMISSION", message: result.error });
      }
      member.productCommissions = result.entries;
    }
    if (typeof req.body.isActive === "boolean") member.isActive = req.body.isActive;
    if (req.body.password && req.body.password.length >= 6) {
      member.passwordHash = await bcrypt.hash(req.body.password, 10);
    }

    await member.save();
    return res.json(toPublicUser(member));
  } catch (error) {
    return handleServerError(res, error, "Error al actualizar miembro del equipo");
  }
};

exports.deleteTeamMember = async (req, res) => {
  try {
    const tenantId = req.user?.tenant;
    const member = await User.findOne({ _id: req.params.id, tenant: tenantId });

    if (!member) {
      return sendError(res, { status: 404, code: "USER_NOT_FOUND", message: "Usuario no encontrado" });
    }

    if (member._id.toString() === req.user._id.toString()) {
      return sendError(res, { status: 400, code: "SELF_DELETE", message: "No podés eliminarte a vos mismo." });
    }

    member.isActive = false;
    await member.save();
    return res.json({ message: "Usuario desactivado", member: toPublicUser(member) });
  } catch (error) {
    return handleServerError(res, error, "Error al desactivar usuario");
  }
};

exports.VALID_ROLES = VALID_ROLES;
