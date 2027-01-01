/* What the website sells, by its own keys (Fatman-Website/src/data/menu.ts: slug:option, and x:<extra>). `pos` is the
   POS item meant for it; it is only used when someone presses "Match the usual items", after that the link is by id. */
const item = (key, label, c, n, more = {}) => ({ key, label, pos: { c, n }, ...more });
const burger = (slug, name) =>
  ['single', 'double'].map((o) => {
    const full = `${name} ${o === 'single' ? 'Single' : 'Double'}`;
    return item(`${slug}:${o}`, full, 'Burgers', full, { extras: true });
  });

const ITEMS = [
  /* swap: the deal's part the customer chooses. What they may choose is a website item too, so it has its own link */
  item('meal-deal:one', 'Meal Deal', 'Deals', 'Meal Deal', {
    swap: { 'Salted Fries': 'salted-fries:one', 'Masala Fries': 'masala-fries:one', 'Peri Peri Fries': 'peri-peri-fries:one' },
  }),
  item('chicken-strips-deal:one', 'Chicken Strips Deal', 'Deals', 'Chicken Strips Deal'),
  ...burger('og-smash', 'OG Smash'),
  ...burger('oklahoma-smash', 'Oklahoma Smash'),
  ...burger('fatman-special', 'FatMan Special'),
  item('salted-fries:one', 'Salted Fries', 'Fries', 'Salted Fries'),
  item('masala-fries:one', 'Masala Fries', 'Fries', 'Masala Fries'),
  item('peri-peri-fries:one', 'Peri Peri Fries', 'Fries', 'Peri Peri Fries'),
  item('loaded-fries:one', 'FatMan Loaded Fries', 'Fries', 'FatMan Loaded Fries'),
  item('chicken-strips:one', 'Chicken Strips', 'Chicken', 'Chicken Strips, 4 pcs + fries', { extras: true }),
  item('soft-drink:one', 'Soft Drink', 'Drinks', 'Soft Drink'),
  item('water:one', 'Water', 'Drinks', 'Water'),
  item('slush:one', 'Slush', 'Drinks', 'Slush'),
  item('cheesecake:one', 'Cheesecake', 'Dessert', 'Cheesecake'),
  item('brownie:one', 'Brownie', 'Dessert', 'Brownie'),
];
const EXTRAS = [
  item('x:patty', 'Extra patty', 'Add-ons', 'Extra Patty'),
  item('x:bacon', 'Beef bacon', 'Add-ons', 'Beef Bacon'),
  item('x:cheese', 'Cheese slice', 'Add-ons', 'Cheese Slice'),
  item('x:jalapeno', 'Jalapeno', 'Add-ons', 'Jalapeno'),
  item('x:pickles', 'Pickles', 'Add-ons', 'Pickles'),
];
const ALL = [...ITEMS, ...EXTRAS];
const BY_KEY = new Map(ALL.map((x) => [x.key, x]));

/* the same phases the website's checkout lists */
const PHASES = [
  ['p1', 'Phase 1'], ['p2', 'Phase 2'], ['p2x', 'Phase 2 Extension'], ['p4', 'Phase 4'], ['p5', 'Phase 5'],
  ['p5x', 'Phase 5 Extension'], ['p6', 'Phase 6'], ['p7', 'Phase 7'], ['p7x', 'Phase 7 Extension'], ['p8', 'Phase 8'],
].map(([id, label]) => ({ id, label }));

module.exports = { ITEMS, EXTRAS, ALL, BY_KEY, PHASES, MAX_EXTRA: 3, MAX_QTY: 20, MAX_LINES: 30 };
