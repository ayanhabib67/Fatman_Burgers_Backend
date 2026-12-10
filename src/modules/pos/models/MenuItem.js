const mongoose = require('mongoose');

/* A deal's contents: one deal holds qty of this menu item. alt lists other items
   (same category, same price) the counter may swap it for, e.g. Masala Fries. */
const partSchema = new mongoose.Schema(
  {
    category: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    qty: { type: Number, default: 1, min: 1 },
    alt: { type: [String], default: undefined },
  },
  { _id: false }
);

const menuItemSchema = new mongoose.Schema(
  {
    outlet: { type: String, required: true, trim: true, lowercase: true },
    category: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    price: { type: Number, required: true, min: 0 },
    cost: { type: Number, default: 0, min: 0 },
    imageKey: { type: String, default: '', trim: true },
    /* a photo the owner uploaded for a deal (Cloudinary, set by the server only); tills that
       know it show it, older ones fall back to imageKey */
    imageUrl: { type: String, default: '', trim: true },
    sortOrder: { type: Number, default: 0 },
    active: { type: Boolean, default: true },
    parts: { type: [partSchema], default: undefined },
  },
  { timestamps: true, versionKey: false }
);

menuItemSchema.index({ outlet: 1, category: 1, name: 1 }, { unique: true });
menuItemSchema.index({ outlet: 1, active: 1, sortOrder: 1 });

module.exports = mongoose.model('PosMenuItem', menuItemSchema);
