const mongoose = require('mongoose');

const deviceSchema = new mongoose.Schema(
  {
    tokenHash: { type: String, required: true, unique: true },
    role: { type: String, enum: ['barista', 'owner', 'waiter'], required: true },
    /* a waiter tablet signs in as one waiter, with their own PIN: every order it sends carries that name */
    staffId: { type: String, default: '' },
    staffName: { type: String, default: '', maxlength: 40 },
    /* signed in with an email (22 Dec 2026): whose, and their access version then. Empty: a PIN */
    account: { type: String, default: '', index: true },
    accessVer: { type: Number, default: 0 },
    outlet: { type: String, required: true, index: true },
    label: { type: String, default: 'device', maxlength: 60 },
    revoked: { type: Boolean, default: false },
    fails: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    lastSeen: { type: Date, default: Date.now },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
  }
);

deviceSchema.index({ outlet: 1, role: 1, revoked: 1 });

module.exports = mongoose.model('PosDevice', deviceSchema);
