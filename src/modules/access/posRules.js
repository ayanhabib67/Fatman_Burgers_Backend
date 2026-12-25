/*
 * What a signed-in person may write from the till (22 Dec 2026). A tablet can only ask: every record it
 * uploads is checked here against that person's permissions. The Counter and Waiter PINs carry no person,
 * so they keep the rights they always had (apply.service calls this only for email sign-ins).
 *
 * Returns '' when the write is fine, else a short word for why not.
 */
const num = (v) => Number(v) || 0;
const isGone = (d) => Boolean(d) && (d.deleted === true || String(d.deleted || '') === 'true');
const lines = (o) =>
  JSON.stringify((Array.isArray(o?.items) ? o.items : []).map((i) => [i.c || '', i.n, num(i.q), num(i.p), i.free ? 1 : 0]));

const orderRefuses = (raw, was, ws, can) => {
  const counter = ws === 'counter';
  const change = counter ? can('counter.orders.change') : can('pos.today.change');
  const remake = counter ? can('counter.orders.remake') : can('pos.today.change');
  const pay = counter ? can('counter.orders.pay') : can('pos.today.pay') || can('pos.accounts.receive');
  const pays = raw.payment || 'Unpaid';

  if (!was) {
    if (raw.remake) return remake ? '' : 'remake';
    if (raw.adj) return change ? '' : 'change';
    if (!counter || !can('counter.sell')) return 'sell';
  }

  /* a discount that was not there before; a bank card's deal is a discount too */
  const pctUp = num(raw.discountPct) > num(was?.discountPct) || (num(raw.discount) > 0 && !num(raw.discountPct) && !num(was?.discount));
  if (pctUp && !(counter ? can('counter.sell.discount') : can('pos.today.pay'))) return 'discount';

  if (!was) {
    if (pays === 'Credit') return can('counter.sell.credit') ? '' : 'credit';
    /* Foodpanda rings as Unpaid on its account. One rung unpaid and paid before the upload arrives paid. */
    if (pays === 'Unpaid') return can('counter.sell.later') || (raw.acct && can('counter.sell.charge')) ? '' : 'later';
    return can('counter.sell.charge') || (can('counter.sell.later') && pay) ? '' : 'charge';
  }

  const paidWas = was.payment || 'Unpaid';
  if (pays !== paidWas) {
    if (!pay) return 'pay';
    if (pays === 'Credit' && counter && !can('counter.sell.credit')) return 'credit';
  }
  const settled = raw.credit?.paid;
  if (settled && !was.credit?.paid) {
    if (settled.by === 'Salary') return can('pos.credit.salary') ? '' : 'salary';
    return can(counter ? 'counter.credit.settle' : 'pos.credit.settle') ? '' : 'settle';
  }
  if (lines(raw) !== lines(was)) {
    const added = counter && can('counter.sell.later') && num(raw.total) > num(was.total);
    if (!change && !added) return 'change';
  }
  if (num(raw.servedAt) !== num(was.servedAt) && !(counter && can('counter.kitchen.served'))) return 'served';
  return '';
};

const waiterOrderRefuses = (raw, was, can) => {
  if (!was) return can('waiter.sell') ? '' : 'sell';
  return lines(raw) === lines(was) || can('waiter.orders.change') ? '' : 'change';
};

const MOVE_RIGHT = {
  counter: { waste: 'counter.till.waste', use: 'counter.till.waste', in: 'counter.stock.expense' },
  pos: { waste: 'pos.stock.waste', use: 'pos.stock.waste', in: 'pos.stock.receive' },
};

/* kind -> department -> does this person have the right? */
const KINDS = {
  voided: { counter: (r, w, can) => can('counter.orders.void'), pos: (r, w, can) => can('pos.today.void') },
  expenses: {
    counter: (r, w, can) => (isGone(r) ? false : can(r.wkg != null ? 'counter.stock.weigh' : 'counter.stock.expense')),
    /* stock that came in is an expense on its stock item: whoever keeps the inventory may add it too */
    pos: (r, w, can) => (isGone(r) ? can('pos.today.expensedel') : can('pos.today.expense') || (num(r.s) > 0 && (!w || num(w.s) > 0) && can('pos.stock.receive'))),
  },
  customItems: { counter: (r, w, can) => can('counter.sell.custom'), pos: (r, w, can) => can('pos.stock.items') },
  accounts: { counter: () => false, pos: (r, w, can) => can('pos.accounts.edit') },
  days: {
    counter: (r, w, can) =>
      r.counted != null && (r.counted !== w?.counted || r.closedAt !== w?.closedAt)
        ? can('counter.till.close')
        : can('counter.till.opening') || can('counter.till.close'),
    pos: (r, w, can) => can('pos.days.close'),
  },
  /* cash put in when a staff credit is settled is written by the settling itself */
  /* an advance (adv: the name) or money for Sheraz (sir) is cash out of the drawer with its own right (25 Dec 2026) */
  moves: {
    counter: (r, w, can) => {
      const tag = r.adv || w?.adv ? 'advance' : r.sir || w?.sir ? 'sheraz' : '';
      if (tag) return (!w || (Boolean(w.adv) === Boolean(r.adv) && Boolean(w.sir) === Boolean(r.sir))) && can(`counter.${tag}.give`);
      return can('counter.till.cash') || (!w && num(r.amount) > 0 && can('counter.credit.settle'));
    },
    pos: (r, w, can) => {
      if (r.adv || r.sir || w?.adv || w?.sir) return isGone(r) && can('pos.advance.remove');
      return can('pos.days.cash') || (!w && num(r.amount) > 0 && can('pos.credit.settle'));
    },
  },
  stock: { counter: () => false, pos: (r, w, can) => can('pos.stock.items') },
  recipes: { counter: () => false, pos: (r, w, can) => can('pos.stock.recipes') },
  /* count, waste, use (taken for the shop without a sale) and in (made here, so nothing was paid) */
  stockmoves: {
    counter: (r, w, can) => (isGone(r) || (w && w.kind !== r.kind) ? false : can(MOVE_RIGHT.counter[r.kind] || 'counter.till.count')),
    pos: (r, w, can) => (!w || w.kind === r.kind) && can(MOVE_RIGHT.pos[r.kind] || 'pos.stock.count'),
  },
  vendors: { counter: () => false, pos: (r, w, can) => can('pos.stock.items') },
  vendormoves: { counter: (r, w, can) => can('counter.till.count'), pos: (r, w, can) => can('pos.stock.items') },
  people: {
    /* the counter opens a credit by typing a new name; waiters are the owner's */
    counter: (r, w, can) => r.role === 'staff' && (!w || w.role === 'staff') && !isGone(r) && can('counter.sell.credit'),
    pos: (r, w, can) => can(r.role === 'staff' && (!w || w.role === 'staff') ? 'pos.credit.names' : 'pos.settings.waiters'),
  },
  outs: { counter: (r, w, can) => can('counter.till.outs'), pos: (r, w, can) => can('pos.stock.outs') },
  /* visit counts, written along with an order or a void */
  customers: {
    counter: (r, w, can) => can('counter.sell') || can('counter.orders'),
    pos: (r, w, can) => can('pos.today.void') || can('pos.today.change'),
  },
  signoffs: {
    counter: (r, w, can) => can('counter.till.sign'),
    waiter: (r, w, can) => can('waiter.orders.sign'),
    pos: (r, w, can) => can('pos.days.sign'),
  },
};

const DEPARTMENT_OF = { barista: 'counter', owner: 'pos', waiter: 'waiter' };

const personRefuses = ({ role, kind, raw, current, can }) => {
  const ws = DEPARTMENT_OF[role];
  const was = current?.data || null;
  if (kind === 'orders') return ws === 'waiter' ? waiterOrderRefuses(raw, was, can) : orderRefuses(raw, was, ws, can);
  const rule = KINDS[kind]?.[ws];
  return rule && rule(raw, was, can) ? '' : kind;
};

module.exports = { personRefuses, DEPARTMENT_OF };
