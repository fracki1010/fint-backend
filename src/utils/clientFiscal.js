const { HttpError } = require("./http");

const IVA_CONDITIONS = [
  "Responsable Inscripto",
  "Monotributista",
  "Exento",
  "No Responsable",
  "Consumidor Final",
];

// Only a sale or voucher that asks for an invoice needs the client's CUIT/DNI and IVA condition.
const assertCanBeInvoiced = (client) => {
  const missing = [];
  if (!client?.taxId?.trim()) missing.push("CUIT/DNI");
  if (!client?.ivaCondition) missing.push("condición de IVA");
  if (missing.length > 0) {
    throw new HttpError(
      422,
      "CLIENT_FISCAL_DATA_REQUIRED",
      `Para facturar a ${client?.name || "este cliente"} falta cargar ${missing.join(" y ")}.`,
    );
  }
};

module.exports = { IVA_CONDITIONS, assertCanBeInvoiced };
