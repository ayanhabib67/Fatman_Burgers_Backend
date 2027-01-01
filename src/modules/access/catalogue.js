/*
 * Every permission in FatMan (22 Dec 2026): department -> page -> action.
 *
 * A key is the path: 'counter' (department), 'counter.orders' (page), 'counter.orders.void' (action).
 * This list is the only place they are written down. The Department permissions page draws it, the
 * till hides what a person does not have, and the server refuses it (posRules.js, hr.routes.js).
 * `tab` is the page's name in the till or HR menu, for the preview of what the person will see.
 */
const a = (key, name, hint = '') => ({ key, name, hint });
const page = (key, name, hint, actions = [], tab = name) => ({ key, name, hint, tab, actions });

const DEPARTMENTS = [
  {
    key: 'counter',
    name: 'Counter',
    hint: 'Rings orders, takes the money and runs the drawer',
    pages: [
      page('sell', 'Sell', 'The menu and the order on the right', [
        a('charge', 'Take payment', 'Charge at once: cash, card or transfer'),
        a('later', 'Pay at the end', 'Send to the kitchen now, paid later'),
        a('discount', 'Give discounts', 'On a new order and when an order is paid'),
        a('credit', 'Put on staff credit'),
        a('custom', 'Add items not on the menu'),
      ]),
      page('orders', 'Orders', 'Paid and unpaid orders of the day', [
        a('pay', 'Mark orders paid'),
        a('change', 'Change orders'),
        a('void', 'Void orders'),
        a('remake', 'Remake items'),
        a('print', 'Print slips again'),
      ]),
      page('till', 'Till', 'The drawer, day close and stock counts', [
        a('close', 'Close the day'),
        a('opening', 'Set opening cash'),
        a('cash', 'Cash in and cash out'),
        a('sign', 'Waiter sign-off'),
        a('count', 'Count the stock'),
        a('waste', 'Record used and wasted stock'),
        a('outs', 'Mark items out of stock'),
        a('printer', 'Kitchen printer and bell'),
      ]),
      page('delivery', 'Delivery', 'Orders from the website, and the riders who take them', [
        a('accept', 'Accept, reject and cancel website orders'),
        a('dispatch', 'Give orders to riders', 'And settle deliveries that go wrong'),
        a('cash', 'Receive cash from riders', 'It goes into the drawer'),
      ]),
      page('kitchen', 'Kitchen', 'Orders waiting at the pass', [a('served', 'Mark as served')]),
      page('stock', 'Stock & Expenses', 'What came in, what is left and what was spent', [
        a('weigh', 'Weigh stock in'),
        a('expense', 'Add stock that came in, log expenses'),
      ]),
      page('credit', 'Staff credit', 'Who ate on credit (opens with the Credit PIN)', [
        a('settle', 'Settle in cash'),
      ], 'Credit'),
      page('advance', 'Advance', 'Advances to staff, paid from the drawer', [a('give', 'Give an advance')]),
      page('sheraz', 'Sheraz', 'Money given to Sheraz from the drawer', [a('give', 'Give money to Sheraz')]),
    ],
  },
  {
    key: 'waiter',
    name: 'Waiter',
    hint: 'Takes orders on a tablet, never touches money',
    pages: [
      page('sell', 'Take orders', 'The menu, table and kitchen notes', [], 'Sell'),
      page('orders', 'My orders', "This waiter's own orders only", [
        a('change', 'Change unpaid orders'),
        a('sign', 'Sign off own shift'),
      ], 'Orders'),
    ],
  },
  {
    key: 'pos',
    name: 'POS Admin',
    hint: "The owner's dashboard: sales, books, stock and settings",
    pages: [
      page('today', 'Sales dashboard', 'Sales, orders, expenses and earlier months', [
        a('pay', 'Mark orders paid', 'With a discount if one is given'),
        a('change', 'Change and remake orders'),
        a('void', 'Void orders'),
        a('print', 'Print slips again'),
        a('expense', 'Add expenses'),
        a('expensedel', 'Delete expenses'),
      ], 'Today'),
      page('pass', 'At the pass', 'Orders waiting in the kitchen', [], 'Pass'),
      page('delivery', 'Delivery', 'Website orders, riders and the delivery area', [
        a('accept', 'Accept, reject and cancel website orders'),
        a('dispatch', 'Give orders to riders', 'And settle deliveries that go wrong'),
        a('cash', 'Receive cash from riders', 'It goes into the drawer'),
        a('riders', 'Add riders and change their PINs'),
        a('setup', 'Area, fees, hours and the website menu'),
      ]),
      page('accounts', 'Accounts', 'Who owes FatMan', [
        a('receive', 'Receive payments'),
        a('edit', 'Add and remove accounts'),
      ]),
      page('credit', 'Staff credit', 'Month by month, who ate what', [
        a('settle', 'Settle in cash'),
        a('salary', 'Cut from salary'),
        a('names', 'Add and remove names'),
        a('pin', 'Change the Credit PIN'),
      ], 'Credit'),
      page('advance', 'Advances', 'Advances and Sheraz, month by month', [a('remove', 'Remove a wrong entry')]),
      page('vendors', 'Expenses & vendors', 'All the money going out: counter, admin and vendors', [
        a('edit', 'Add and edit vendors, set their rates'),
        a('pay', 'Enter vendor payments'),
        a('change', 'Correct and remove payments, price deliveries'),
      ], 'Expenses'),
      page('days', 'Close day', 'Day closes and waiter sign-off', [
        a('close', 'Close the day'),
        a('cash', 'Cash in and cash out'),
        a('sign', 'Waiter sign-off'),
      ]),
      page('deals', 'Deals', 'Deals on the menu', [
        a('edit', 'Make and edit deals'),
        a('onoff', 'Turn deals on and off'),
      ]),
      page('stock', 'Inventory', 'Stock on the shelf, what came in, the register and recipes', [
        a('receive', 'Add stock that came in', 'With what was paid for it'),
        a('count', 'Count the stock'),
        a('waste', 'Record used and wasted stock'),
        a('items', 'Add and edit stock items'),
        a('recipes', 'Edit recipes'),
        a('outs', 'Mark items out of stock'),
      ]),
      page('gas', 'Gas', 'Gas cylinders and usage'),
      page('reviews', 'Reviews', 'What customers said'),
      page('reports', 'Sales report', 'Download sales, tax, discounts and every expense, staff pay included, as PDF or Excel, and a report of each other page they can open', [], 'Reports'),
      page('settings', 'Settings', 'Waiters, printer, PINs and backup', [
        a('waiters', 'Waiters and tablet PINs'),
        a('pins', 'Change the Counter PIN'),
        a('printer', 'Kitchen printer'),
        a('export', 'Download data and backup'),
      ]),
    ],
  },
  {
    key: 'hr',
    name: 'HR',
    hint: 'Staff, attendance, leave and the gate machine',
    pages: [
      page('home', 'HR home', 'Who is in, late and waiting for approval', [], 'Home'),
      page('staff', 'Staff', 'Everyone on the staff list', [
        a('add', 'Add staff'),
        a('edit', 'Edit staff'),
        a('status', 'Set active or inactive'),
        a('remove', 'Remove staff'),
        a('export', 'Download the list'),
      ]),
      page('attendance', 'Attendance', "Daily attendance and everyone's timesheet"),
      page('leave', 'Leave & approvals', "Everyone's leave", [
        a('apply', 'Apply for others'),
        a('decide', 'Approve and reject'),
        a('balance', 'Change leave balances'),
        a('holidays', 'Add and remove holidays'),
      ], 'Leave'),
      page('overtime', 'Overtime', '', [a('add', 'Start and end overtime'), a('remove', 'Delete overtime')]),
      page('corrections', 'Attendance corrections', '', [
        a('add', 'Ask for others'),
        a('decide', 'Approve and reject'),
      ], 'Corrections'),
      page('board', 'Who is in', 'The live board', [], 'Live board'),
      page('logs', 'Punch logs', 'Every punch from the gate machine'),
      page('devices', 'Gate machines', '', [a('sync', 'Fetch all punches again')]),
      page('shifts', 'Shifts', '', [a('edit', 'Add and turn shifts off')]),
      page('mine', 'My own timesheet and leave', 'Only their own days, leave and corrections', [], 'My timesheet'),
    ],
  },
];

const ALL = [];
const PAGE_KEYS = new Set();
for (const d of DEPARTMENTS) {
  for (const p of d.pages) {
    PAGE_KEYS.add(`${d.key}.${p.key}`);
    ALL.push(`${d.key}.${p.key}`);
    for (const act of p.actions) ALL.push(`${d.key}.${p.key}.${act.key}`);
  }
}
const VALID = new Set(ALL);

/* The report shows everything at once, what staff were paid too: no role brings it, the super admin gives it by hand. */
const BY_HAND = new Set(['pos.reports']);
const under = (...departments) => ALL.filter((k) => departments.includes(k.split('.')[0]) && !BY_HAND.has(k));
/* paying vendors is the partners' (1 Jan 2027): a manager gets it only by hand */
const noVendors = (perms) => perms.filter((k) => !k.startsWith('pos.vendors'));

/* One-tap starting points. The person can be changed afterwards, switch by switch. */
const ROLES = [
  { key: 'Counter', hint: 'Everything on the counter', perms: under('counter') },
  { key: 'Waiter', hint: 'Orders on a tablet', perms: under('waiter') },
  { key: 'Manager', hint: 'Counter and POS Admin', perms: noVendors(under('counter', 'pos')) },
  { key: 'HR', hint: 'Everything in HR', perms: under('hr') },
  { key: 'Partner', hint: 'Counter, POS Admin and HR', perms: under('counter', 'pos', 'hr') },
];

/** Keeps known keys only; an action counts only while its page is on. */
const cleanPerms = (list) => {
  const asked = new Set((Array.isArray(list) ? list : []).map(String).filter((k) => VALID.has(k)));
  return ALL.filter((k) => asked.has(k) && (PAGE_KEYS.has(k) || asked.has(k.split('.').slice(0, 2).join('.'))));
};

const hasDepartment = (perms, department) => {
  for (const k of perms) if (k.startsWith(`${department}.`)) return true;
  return false;
};

module.exports = { DEPARTMENTS, ROLES, ALL, cleanPerms, hasDepartment };
