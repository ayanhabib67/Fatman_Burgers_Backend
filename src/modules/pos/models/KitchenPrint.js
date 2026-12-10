const mongoose = require('mongoose');

/* What the kitchen has been given on paper, per order (10 Dec 2026). Whichever device prints a
   kitchen slip records it here first, so a slip comes out once even with two tills, a waiter's
   tablet and the kitchen printer all watching the same order. lines is the order as last printed,
   so a later change prints only what changed. Kept three days. */
const kitchenPrintSchema = new mongoose.Schema(
  {
    outlet: { type: String, required: true },
    key: { type: String, required: true },
    sig: { type: String, default: '' },
    lines: { type: [mongoose.Schema.Types.Mixed], default: [] },
    voided: { type: Boolean, default: false },
    by: { type: String, default: '', maxlength: 60 },
    at: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

kitchenPrintSchema.index({ outlet: 1, key: 1 }, { unique: true });
kitchenPrintSchema.index({ at: 1 }, { expireAfterSeconds: 3 * 24 * 3600 });

module.exports = mongoose.model('PosKitchenPrint', kitchenPrintSchema);
