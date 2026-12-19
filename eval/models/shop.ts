// An independent TypeScript model of eval/tasks/shop/spec.md, written from the spec (not from the Kiln
// reference). The UI focus follows the spec's summary of skill/ui.md for one evenly spaced column of buttons:
// moves use the previous tick's layout (which buttons were enabled), the first move focuses the first enabled
// button, ui-accept fires the focused button if it is enabled in this tick's tree, and a focused button that is
// disabled in this tick's tree hands the focus to the nearest enabled one (the one above on a tie).
const ITEMS = [["Sword", 1250, 2], ["Shield", 900, 1], ["Potion", 155, 5], ["Bow", 1250, 1], ["Arrows", 45, 20], ["Lantern", 600, 0]] as const;
export const MUT: Record<string, boolean> = {};

export type State = {
  money: number; bought: number; sort: number; time: number; stock: number[]; bag: { item: number; paid: number }[]; receipt: string;
  focus: number | null; prevEnabled: boolean[] | null; texts: string[]; disabled: string[]; focusedText: string | null;
};
export const reset = (): State => ({ money: 3000, bought: 0, sort: 0, time: 0, stock: ITEMS.map(i => i[2]), bag: [], receipt: "Welcome",
  focus: null, prevEnabled: null, texts: [], disabled: [], focusedText: null });

export const money = (c: number) => `${Math.floor(c / 100)}.${MUT.noPad ? String(c % 100) : String(c % 100).padStart(2, "0")}`;
const price = (s: State, i: number) => { const p = ITEMS[i][1]; return s.bought >= (MUT.discountAt4 ? 4 : 3) ? p - (MUT.roundUp ? Math.ceil(p / 10) : Math.floor(p / 10)) : p; };
const byName = (a: number, b: number) => (ITEMS[a][0] < ITEMS[b][0] ? -1 : ITEMS[a][0] > ITEMS[b][0] ? 1 : 0);
export function order(s: State) {
  const all = [0, 1, 2, 3, 4, 5];
  if (s.sort === 1) return all.sort(byName);
  if (MUT.soldOutInPlace) return all.sort((a, b) => price(s, a) - price(s, b) || byName(a, b));
  const inStock = all.filter(i => s.stock[i] > 0).sort((a, b) => price(s, a) - price(s, b) || (MUT.tieById ? a - b : byName(a, b)));
  return [...inStock, ...all.filter(i => s.stock[i] === 0).sort(byName)];
}

export type Input = { "ui-up"?: boolean; "ui-down"?: boolean; "ui-accept"?: boolean };
export function step(s: State, inp: Input) {
  // 1. the focus move, by last tick's layout
  if (s.prevEnabled && (inp["ui-up"] || inp["ui-down"])) {
    const en = s.prevEnabled;
    if (s.focus === null) { const k = en.indexOf(true); if (k >= 0) s.focus = k; }
    else if (inp["ui-down"]) { for (let k = s.focus + 1; k < en.length; k++) if (en[k]) { s.focus = k; break; } }
    else { for (let k = s.focus - 1; k >= 0; k--) if (en[k]) { s.focus = k; break; } }
  }
  // 2. the screen, from the state at the start of the tick
  const ord = order(s), items = ord.map(i => `${ITEMS[i][0]} ${money(price(s, i))} x${s.stock[i]}`);
  const bagText = s.bag.length ? s.bag.map(b => ITEMS[b.item][0]).join(", ") : "empty";
  const buttons = [...items, s.sort === 0 ? "Sort: price" : "Sort: name", "Sell"];
  const en = [...ord.map(i => s.stock[i] > 0), true, s.bag.length > 0];
  s.texts = [`Gold: ${money(s.money)}`, `Bag: ${bagText}`, s.receipt, ...buttons];
  s.disabled = buttons.filter((_, k) => !en[k]);
  // 3. ui-accept fires the focused button if it is enabled now
  const fired = inp["ui-accept"] && s.focus !== null && en[s.focus] ? s.focus : -1;
  // 4. a focused button that is disabled now: the nearest enabled one, the upper on a tie
  if (s.focus !== null && !en[s.focus]) {
    for (let d = 1; d < en.length; d++) {
      if (s.focus - d >= 0 && en[s.focus - d]) { s.focus -= d; break; }
      if (s.focus + d < en.length && en[s.focus + d]) { s.focus += d; break; }
    }
  }
  s.focusedText = s.focus === null ? null : buttons[s.focus];
  s.prevEnabled = en;
  // 5. the action
  if (fired >= 0 && fired < 6) {
    const i = ord[fired], p = price(s, i);
    if (s.bag.length >= 6 && !(MUT.moneyFirst && s.money < p)) s.receipt = "Bag full";
    else if (s.money < p) s.receipt = `Need ${money(p - s.money)} more`;
    else { s.money -= p; s.stock[i]--; s.bag.push({ item: i, paid: p }); s.bought++; s.receipt = `Bought ${ITEMS[i][0]} for ${money(p)}`; }
  } else if (fired === 6) s.sort = 1 - s.sort;
  else if (fired === 7) {
    const b = MUT.sellFirst ? s.bag.shift()! : s.bag.pop()!, r = MUT.refundUp ? Math.ceil(b.paid / 2) : MUT.refundList ? Math.floor(ITEMS[b.item][1] / 2) : Math.floor(b.paid / 2);
    s.money += r; if (!MUT.sellNoRestock) s.stock[b.item]++; s.receipt = `Sold ${ITEMS[b.item][0]} for ${money(r)}`;
    if (MUT.sellLowersBought) s.bought--;
  }
  s.time++;
}

export const columns = (s: State) => ({
  "Shop.money": s.money, "Shop.bought": s.bought, "Shop.bag": s.bag.length, "Shop.sort": s.sort, "Shop.time": s.time,
  "ui:texts": s.texts, "ui:focused": s.focusedText, "ui:disabled": s.disabled,
});

export const tickInput = (i: Input, k: number): Input => (k === 0 ? i : {});

// random key presses for crosscheck: one key per tick (two at once is outside the spec's summary of the focus)
export function randomScript(r: () => number) {
  const segs: { ticks: number; input?: Input }[] = [{ ticks: 2 }];
  for (let t = 0; t < 600;) {
    const x = r(), input: Input = x < 0.4 ? { "ui-down": true } : x < 0.7 ? { "ui-up": true } : { "ui-accept": true };
    const ticks = 1 + (r() < 0.7 ? 0 : Math.floor(r() * 4));
    segs.push({ ticks, input }); t += ticks;
  }
  return segs;
}

// D(own) U(p) A(ccept) one tick each, "." an idle tick, "3." three
const KEY: Record<string, Input> = { D: { "ui-down": true }, U: { "ui-up": true }, A: { "ui-accept": true } };
export function keys(path: string) {
  const out: { ticks: number; input?: Input }[] = [];
  for (const m of path.matchAll(/(\d*)([DUA.])/g)) {
    const n = m[1] ? +m[1] : 1;
    if (m[2] === ".") out.push({ ticks: n }); else for (let k = 0; k < n; k++) out.push({ ticks: 1, input: KEY[m[2]] });
  }
  return out;
}

export const MUTANTS: Record<string, string> = {
  discountAt4: "the discount starts after 4 purchases", roundUp: "the discount rounds up", soldOutInPlace: "price order keeps sold-out items in place",
  tieById: "equal prices in table order, not by name", sellFirst: "Sell takes the first item", refundUp: "the refund rounds up",
  refundList: "the refund is half the list price", sellLowersBought: "selling lowers bought", noPad: "cents not zero-padded",
  moneyFirst: "money is checked before the bag", sellNoRestock: "selling doesn't restock",
};

// held-out scenarios (eval/models/build.ts fills in the expected values); every script starts with idle ticks,
// since Kiln moves the focus by the previous tick's layout
const T = "ui:texts", F = "ui:focused", X = "ui:disabled";
export const SCENARIOS = [
  { file: "screen", name: "the first screen: texts, disabled buttons, no focus; the first move focuses the first button; no wrap at the top",
    script: keys("2.DU.U2."),
    checks: [["start-money", 0, "Shop.money"], ["start-sort", 0, "Shop.sort"], ["texts", 1, T], ["disabled", 1, X], ["no-focus", 2, F], ["time-2", 2, "Shop.time"],
      ["first-move", 3, F], ["up-at-top-stays", 4, F], ["still-first", 6, F], ["time-7", 7, "Shop.time"]] },
  { file: "buy", name: "buying arrows: the tick of the purchase still shows the old screen; the next one shows the new money, bag, receipt and stock",
    script: keys("2.DA2."),
    checks: [["accept-tick-money", 4, "Shop.money"], ["accept-tick-bought", 4, "Shop.bought"], ["accept-tick-bag", 4, "Shop.bag"], ["accept-tick-old-screen", 4, T],
      ["after-texts", 5, T], ["sell-enabled", 5, X], ["focus-stays", 5, F]] },
  { file: "bow", name: "the last bow sells out: it moves to the sold-out end; the focused position now shows the sword, which the next accept buys",
    script: keys("2.DDDDA.A2."),
    checks: [["focus-bow", 6, F], ["bow-bought", 7, "Shop.money"], ["bow-moves-last", 8, T], ["bow-disabled", 8, X], ["focus-now-sword", 8, F], ["sword-bought", 9, "Shop.money"],
      ["two-bought", 9, "Shop.bought"], ["screen-after-sword", 10, T]] },
  { file: "discount", name: "two swords (the focus falls back to the bow), then arrows: from the 4th purchase prices drop a tenth; a full bag beats a short purse",
    script: keys("2.DDDDDAA2.UUUUAAAAA.DDA2."),
    checks: [["two-swords", 9, "Shop.money"], ["focus-falls-back", 10, F], ["sold-out-sword", 10, X], ["third-full-price", 16, "Shop.money"], ["prices-drop", 17, T],
      ["fourth-discounted", 17, "Shop.money"], ["bag-6", 19, "Shop.bag"], ["money-19", 19, "Shop.money"], ["full-no-money-change", 20, "Shop.money"], ["bag-full-receipt", 21, T],
      ["focus-shield", 23, F], ["full-and-short", 25, T], ["no-purchase", 25, "Shop.bought"], ["full-and-short-later", 26, T]] },
  { file: "need", name: "not enough money: the receipt says how much more (at the current price), nothing is bought",
    script: keys("2.DDDDDAA2.A2.U.A2.UUADDA2."),
    checks: [["need-bow", 13, T], ["need-nothing-bought", 13, "Shop.bought"], ["need-money", 13, "Shop.money"], ["focus-shield", 15, F], ["need-shield", 18, T],
      ["arrows-bought", 22, "Shop.money"], ["need-discounted", 26, T], ["need-26-money", 26, "Shop.money"]] },
  { file: "sell", name: "selling: the last item first, half the price paid rounded down, stock back; Sell disables when the bag is empty and the focus moves up",
    script: keys("2.DAAADDA.DA.UUUA.7DAAAAAA2.U.A2."),
    checks: [["shield-gone", 10, T], ["focus-to-bow", 10, F], ["sword-discounted", 12, "Shop.money"], ["full", 17, "Shop.bag"], ["focus-sell", 23, F], ["first-sell", 26, "Shop.money"],
      ["sold-arrows", 27, T], ["sold-sword-half", 28, T], ["sold-shield-405", 29, T], ["shield-back", 29, X], ["full-price-arrow-refund", 31, T], ["empty", 31, "Shop.bag"],
      ["bought-unchanged", 31, "Shop.bought"], ["money-back", 31, "Shop.money"], ["empty-screen", 32, T], ["sell-disabled", 32, X], ["focus-moved-to-sort", 32, F],
      ["up-skips-lantern", 34, F], ["buy-again", 36, "Shop.money"], ["discount-stays", 37, T]] },
  { file: "sort", name: "sorting by name: the Sort button keeps the focus; a sold-out item stays in place, disabled, and hands the focus up; sorting back",
    script: keys("2.7DA2.UUUUA2.A2.DDDA2.UUA2.3DA2."),
    checks: [["sort-pressed", 10, "Shop.sort"], ["receipt-kept", 11, T], ["focus-on-sort-name", 11, F], ["focus-bow", 16, F], ["bow-bought", 17, "Shop.money"],
      ["bow-disabled-in-place", 18, T], ["disabled-by-name", 18, X], ["focus-up-to-arrows", 18, F], ["arrows-bought", 20, "Shop.money"], ["sword-at-discount", 27, T],
      ["potion-bought", 31, "Shop.money"], ["focus-sort", 36, F], ["back-to-price", 37, "Shop.sort"], ["price-order-again", 38, T], ["price-disabled", 38, X], ["focus-kept", 38, F]] },
];
