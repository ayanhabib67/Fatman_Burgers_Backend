const mongoose = require('mongoose');

/* Every order Foodpanda dispatched to us, exactly as it came, plus where it stands with Foodpanda.
   The till sees the order as a normal PosRecord (kind 'orders'); this is the integration's own
   record: the raw payload for disputes, the callback URLs, and the outbox of status updates we
   still owe Foodpanda (pending), which the worker retries until they land or give up. */

const eventSchema = new mongoose.Schema(
  {
    at: { type: Date, default: Date.now },
    type: { type: String, required: true },
    detail: { type: String, default: '' },
  },
  { _id: false }
);

const pendingSchema = new mongoose.Schema(
  {
    action: { type: String, enum: ['accept', 'reject', 'prepared', 'picked_up'], required: true },
    url: { type: String, default: '' },
    body: { type: mongoose.Schema.Types.Mixed, default: null },
    attempts: { type: Number, default: 0 },
    firstAt: { type: Date, default: Date.now },
    nextAt: { type: Date, default: Date.now },
    giveUpAt: { type: Date, required: true },
    by: { type: String, default: '' },
  },
  { _id: false }
);

const foodpandaOrderSchema = new mongoose.Schema(
  {
    token: { type: String, required: true },
    code: { type: String, default: '' },
    shortCode: { type: String, default: '' },
    remoteId: { type: String, required: true },
    outlet: { type: String, required: true },
    remoteOrderId: { type: String, required: true },
    posId: { type: Number, required: true },
    posNo: { type: Number, default: 0 },
    type: { type: String, default: 'unknown' },
    test: { type: Boolean, default: false },
    preOrder: { type: Boolean, default: false },
    expiryDate: { type: Date, default: null },
    status: {
      type: String,
      enum: ['new', 'accepted', 'rejected', 'cancelled', 'prepared', 'picked_up'],
      default: 'new',
    },
    acceptanceTime: { type: String, default: '' },
    rejectReason: { type: String, default: '' },
    /* why it was cancelled: Foodpanda's message, 'expired' (not answered in time), 'swept' (found on their cancelled list) */
    cancelReason: { type: String, default: '' },
    /* the rider pickup time after the shop moved it (prep time adjustment); '' = Foodpanda's own */
    pickupAt: { type: String, default: '' },
    /* a product modification sent and not yet answered (Foodpanda allows one at a time) */
    modifying: { type: mongoose.Schema.Types.Mixed, default: null },
    /* the order as first dispatched, kept when a product modification replaces raw */
    rawOriginal: { type: mongoose.Schema.Types.Mixed, default: null },
    callbackUrls: { type: mongoose.Schema.Types.Mixed, default: {} },
    pending: { type: pendingSchema, default: null },
    posWritten: { type: Boolean, default: false },
    posError: { type: String, default: '' },
    lastError: { type: String, default: '' },
    missingItems: { type: Number, default: 0 },
    raw: { type: mongoose.Schema.Types.Mixed, required: true },
    events: { type: [eventSchema], default: [] },
  },
  { timestamps: true, versionKey: false, minimize: false }
);

foodpandaOrderSchema.index({ token: 1 }, { unique: true });
foodpandaOrderSchema.index({ remoteId: 1, remoteOrderId: 1 }, { unique: true });
foodpandaOrderSchema.index({ outlet: 1, posId: 1 }, { unique: true });
foodpandaOrderSchema.index({ 'pending.nextAt': 1 }, { partialFilterExpression: { 'pending.action': { $exists: true } } });
foodpandaOrderSchema.index({ posWritten: 1, createdAt: 1 });
foodpandaOrderSchema.index({ status: 1, expiryDate: 1 });

module.exports = mongoose.model('FoodpandaOrder', foodpandaOrderSchema);
