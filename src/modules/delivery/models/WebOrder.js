const mongoose = require('mongoose');

/* One order from the customer website, from "placed" to "delivered". The POS order (a Record of kind 'orders') is
   written once, when the restaurant accepts; pos.id and pos.no tie the two together. Four things move on their own:
     status           the kitchen's side
     delivery.status  the rider's side
     pay.state        the money: due -> collected (the rider holds the cash) -> handed (in the drawer), or paid (at the
                      counter, or by card or transfer before the rider left)
     issue            something the dispatcher must look at */
const STATUS = ['placed', 'confirmed', 'preparing', 'ready', 'completed', 'rejected', 'expired', 'cancelled'];
const TRIP = ['none', 'assigned', 'accepted', 'picked_up', 'on_way', 'arrived', 'delivered', 'failed'];
const PAY = ['due', 'collected', 'handed', 'paid', 'void'];

const point = { _id: false, lat: Number, lng: Number };

const webOrderSchema = new mongoose.Schema(
  {
    outlet: { type: String, required: true },
    ref: { type: String, required: true, unique: true }, // what the customer reads out: W-7K2QF
    idem: { type: String, required: true, unique: true }, // the browser's key for this checkout: one key, one order
    tokenHash: { type: String, required: true, unique: true }, // the tracking link's key, hashed
    tokenUntil: { type: Date, required: true },

    service: { type: String, enum: ['delivery', 'pickup'], required: true },
    status: { type: String, enum: STATUS, default: 'placed' },
    reason: { type: String, default: '', maxlength: 160 }, // why it was rejected, cancelled or not delivered
    acceptBy: { type: Date, required: true }, // nobody accepted by then: the order expires

    customer: { _id: false, name: String, phone: String },
    address: { _id: false, phase: String, phaseLabel: String, street: String, house: String, landmark: String },
    pin: { type: new mongoose.Schema(point, { _id: false }), default: null },
    distKm: { type: Number, default: 0 },
    note: { type: String, default: '', maxlength: 200 },

    lines: { type: [mongoose.Schema.Types.Mixed], default: [] }, // as the till keeps them (n, c, p, k, q, mods, parts)
    food: Number,
    rate: Number,
    tax: Number,
    discount: { type: Number, default: 0 },
    fee: { type: Number, default: 0 },
    total: Number,
    method: { type: String, default: 'Cash' },

    pos: { _id: false, id: { type: Number, default: 0 }, no: { type: Number, default: 0 } },

    pay: {
      _id: false,
      state: { type: String, enum: PAY, default: 'due' },
      amount: { type: Number, default: 0 },
      rider: { type: String, default: '' },
      riderName: { type: String, default: '' },
      at: { type: Date, default: null },
      handedAt: { type: Date, default: null },
      handedBy: { type: String, default: '' },
    },

    delivery: {
      _id: false,
      status: { type: String, enum: TRIP, default: 'none' },
      rider: { type: String, default: '' },
      riderName: { type: String, default: '' },
      trip: { type: Number, default: 0 }, // goes up with every assignment, so a former rider's late call is refused
      since: { type: Date, default: null },
    },
    /* the rider's id while this order is their trip on the road: unique, so a rider can only be on one */
    onRoad: { type: String, default: undefined },

    issue: { _id: false, open: { type: Boolean, default: false }, kind: String, note: String, at: Date, by: String },

    /* the rider's phone during a trip. Only the last place is kept, and it is wiped when the trip ends */
    fix: { type: new mongoose.Schema({ ...point, acc: Number, at: Date, seq: Number }, { _id: false }), default: null },
    gps: { _id: false, state: { type: String, default: '' }, at: { type: Date, default: null } },
    seenAt: { type: Date, default: null },

    times: { type: mongoose.Schema.Types.Mixed, default: {} },
    log: { type: [mongoose.Schema.Types.Mixed], default: [] }, // who did what, when, and why
  },
  { timestamps: true, versionKey: false, minimize: false }
);

webOrderSchema.index({ outlet: 1, status: 1, createdAt: -1 });
webOrderSchema.index({ outlet: 1, 'pos.id': 1 });
webOrderSchema.index({ outlet: 1, 'delivery.rider': 1, createdAt: -1 });
webOrderSchema.index({ outlet: 1, 'pay.state': 1, 'pay.rider': 1 });
webOrderSchema.index({ 'customer.phone': 1, status: 1 });
webOrderSchema.index({ onRoad: 1 }, { unique: true, partialFilterExpression: { onRoad: { $type: 'string' } } });

const WebOrder = mongoose.model('WebOrder', webOrderSchema);
WebOrder.OPEN = ['placed', 'confirmed', 'preparing', 'ready'];
module.exports = WebOrder;
