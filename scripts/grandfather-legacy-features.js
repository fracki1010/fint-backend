// Marks every existing tenant with legacyFeatures = true, so it keeps supplier_account,
// quotes and banking after the base plan was reduced. Run it BEFORE deploying the change.
// Dry run by default. Pass --apply to write.
require("dotenv").config();
const mongoose = require("mongoose");
const Tenant = require("../src/models/tenant.model");

const apply = process.argv.includes("--apply");

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  console.log(`Database: ${mongoose.connection.name}`);

  const filter = { legacyFeatures: { $ne: true } };
  const pending = await Tenant.countDocuments(filter);
  console.log(`${pending} tenant(s) without legacyFeatures.`);

  if (apply && pending > 0) {
    const result = await Tenant.updateMany(filter, { $set: { legacyFeatures: true } });
    console.log(`Applied: ${result.modifiedCount} tenant(s) updated.`);
  } else if (!apply) {
    console.log("Dry run: pass --apply to write.");
  }

  await mongoose.disconnect();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
