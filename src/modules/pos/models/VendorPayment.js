const mongoose = require('mongoose');

/* One payment to a vendor (1 Jan 2027). Removed ones are kept with `gone`, and every change keeps what it was. */
const vendorPaymentSchema = new mongoose.Schema(
  {
    outlet: { type: String, required: true },
    id: { type: String, required: true }, // made by the till, so a save sent twice is one payment
    vendor: { type: String, required: true },
    amount: { type: Number, required: true },
    day: { type: String, required: true }, // the day it was paid
    from: { type: String, required: true }, // the days it pays for
    to: { type: String, required: true },
    material: { type: String, required: true },
    qty: { type: Number, required: true },
    unit: { type: String, default: '' },
    method: { type: String, required: true, enum: ['Cash', 'Cheque', 'Transfer'] },
    paidBy: { type: String, required: true },
    note: { type: String, default: '' },
    enteredBy: { type: String, default: '' }, // from the sign-in, never typed
    account: { type: String, default: '' },
    editedBy: { type: String, default: '' },
    editedAt: { type: Date },
    gone: { type: Boolean, default: false },
    was: { type: [mongoose.Schema.Types.Mixed], default: [] },
  },
  { timestamps: true, versionKey: false }
);

vendorPaymentSchema.index({ outlet: 1, id: 1 }, { unique: true });
vendorPaymentSchema.index({ outlet: 1, vendor: 1, day: -1 });

module.exports = mongoose.model('PosVendorPayment', vendorPaymentSchema);
