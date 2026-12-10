const mongoose = require('mongoose');

/* A waiter's own PIN (10 Dec 2026). The waiter is a "people" record the tills keep (name, photo);
   only the PIN's hash lives here, never on the devices. The PIN alone says who signs in, so two
   waiters of one outlet never share one. */
const waiterPinSchema = new mongoose.Schema(
  {
    outlet: { type: String, required: true },
    personId: { type: String, required: true },
    name: { type: String, default: '', maxlength: 40 },
    pinHash: { type: String, required: true },
    active: { type: Boolean, default: true },
  },
  { timestamps: true, versionKey: false }
);

waiterPinSchema.index({ outlet: 1, personId: 1 }, { unique: true });
waiterPinSchema.index({ outlet: 1, pinHash: 1 }, { unique: true, partialFilterExpression: { active: true } });

module.exports = mongoose.model('PosWaiterPin', waiterPinSchema);
