const mongoose = require('mongoose');

/* A delivery rider. Added by the owner, signs in to /rider/ with a phone number and a 6-digit PIN. */
const riderSchema = new mongoose.Schema(
  {
    outlet: { type: String, required: true },
    name: { type: String, required: true, trim: true, maxlength: 40 },
    phone: { type: String, required: true },
    pinHash: { type: String, required: true, select: false },
    active: { type: Boolean, default: true },
    duty: { type: Boolean, default: false },
    dutyAt: { type: Date, default: null },
    seenAt: { type: Date, default: null },
    fails: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false }
);
riderSchema.index({ outlet: 1, phone: 1 }, { unique: true });

module.exports = mongoose.model('DeliveryRider', riderSchema);
