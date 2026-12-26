const mongoose = require('mongoose');

/* Which POS menu item a website item is: website key -> the item's id. Made by a person, never guessed from a name. */
const webMenuLinkSchema = new mongoose.Schema(
  {
    outlet: { type: String, required: true },
    key: { type: String, required: true },
    item: { type: mongoose.Schema.Types.ObjectId, required: true },
    by: { type: String, default: '', maxlength: 60 },
  },
  { timestamps: true, versionKey: false }
);
webMenuLinkSchema.index({ outlet: 1, key: 1 }, { unique: true });

module.exports = mongoose.model('WebMenuLink', webMenuLinkSchema);
