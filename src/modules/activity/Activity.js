const mongoose = require('mongoose');

/*
 * One thing a person did that no other record keeps (1 Jan 2027): deals, PINs, sign-ins, and the HR pages
 * without a history of their own. What the tills write is in PosJournal, staff and permissions in
 * HrEmployeeAudit, leave in HrLeaveAudit; activity.service reads them all together. Only ever added to.
 */
const activitySchema = new mongoose.Schema(
  {
    account: { type: String, default: '' },
    name: { type: String, default: '' },
    role: { type: String, default: '' }, // the till's side: barista, owner, waiter; '' is HR
    area: { type: String, enum: ['orders', 'money', 'stock', 'staff', 'access', 'signin'], required: true },
    text: { type: String, required: true },
    details: { type: [mongoose.Schema.Types.Mixed], default: [] },
    bad: { type: Boolean, default: false }, // something was removed or switched off
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false }
);

activitySchema.index({ createdAt: -1 });
activitySchema.index({ account: 1, createdAt: -1 });

module.exports = mongoose.model('Activity', activitySchema);
