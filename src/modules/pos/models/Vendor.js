const mongoose = require('mongoose');

/* Someone FatMan buys from: gas cylinders, meat, packaging (1 Jan 2027). Added once; payments hang on it. */
const vendorSchema = new mongoose.Schema(
  {
    outlet: { type: String, required: true },
    id: { type: String, required: true },
    name: { type: String, required: true },
    nameKey: { type: String, required: true }, // the name as compared: one vendor, one entry
    phone: { type: String, default: '' },
    supplies: { type: String, default: '' },
    /* buying on credit: what the vendor lets us owe (0: not on credit) and the amount the reminder starts at */
    limit: { type: Number, default: 0 },
    warnAt: { type: Number, default: 0 },
    opening: { type: Number, default: 0 }, // already owed when `since` began
    since: { type: String, default: '' }, // deliveries and payments count from this day
    items: { type: [Number], default: [] }, // the stock items this vendor brings
    /* what the goods cost (1 Jan 2027): `rate` PKR for every `per` of the item's own unit, said as `unit` (1,500 per kg: per 1000 g) */
    rates: { type: [{ _id: false, s: Number, rate: Number, per: Number, unit: String }], default: [] },
    gone: { type: Boolean, default: false },
    addedBy: { type: String, default: '' },
  },
  { timestamps: true, versionKey: false }
);

vendorSchema.index({ outlet: 1, id: 1 }, { unique: true });
vendorSchema.index({ outlet: 1, nameKey: 1 }, { unique: true, partialFilterExpression: { gone: false } });

module.exports = mongoose.model('PosVendor', vendorSchema);
