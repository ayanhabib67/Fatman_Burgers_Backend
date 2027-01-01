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
    gone: { type: Boolean, default: false },
    addedBy: { type: String, default: '' },
  },
  { timestamps: true, versionKey: false }
);

vendorSchema.index({ outlet: 1, id: 1 }, { unique: true });
vendorSchema.index({ outlet: 1, nameKey: 1 }, { unique: true, partialFilterExpression: { gone: false } });

module.exports = mongoose.model('PosVendor', vendorSchema);
