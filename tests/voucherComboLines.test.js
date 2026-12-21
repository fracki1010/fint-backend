/**
 * @fileoverview Combo lines on vouchers list their components, scaled by the line quantity.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { generateVoucherPdf, comboDetailText } = require("../src/utils/voucherPdf");

describe("combo lines on vouchers", () => {
  it("lists each component scaled by the line quantity", () => {
    const item = {
      product: "Pack",
      comboId: "64b000000000000000000001",
      quantity: 2,
      components: [
        { name: "Proteina", quantity: 1 },
        { name: "Creatina", quantity: 2 },
      ],
    };
    expect(comboDetailText(item, 2)).toBe("Incluye: Proteina x2, Creatina x4");
  });

  it("generates a delivery note for an order that contains a combo", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voucher-combo-"));
    const outputPath = path.join(dir, "remito.pdf");
    await generateVoucherPdf({
      voucherType: "delivery_note",
      voucherNumber: "R-0001",
      order: {
        orderNumber: "1",
        totalAmount: 40,
        items: [
          {
            product: "Pack",
            comboId: "64b000000000000000000001",
            quantity: 2,
            price: 20,
            components: [{ name: "Proteina", quantity: 1 }],
          },
        ],
      },
      client: { name: "Consumidor Final" },
      store: { name: "Tienda" },
      payment: {},
      outputPath,
    });
    expect(fs.statSync(outputPath).size).toBeGreaterThan(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
