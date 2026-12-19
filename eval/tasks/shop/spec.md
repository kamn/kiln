# Task: shop (open-ended, UI)

Write `solution.kiln`: a shop screen, played with the keyboard. Six items with prices and stock, a bag that holds
what you bought, a loyalty discount, two sort orders, and selling back the last purchase. Everything is shown
with Kiln's UI words and driven with Kiln's UI focus (`ui-up`, `ui-down`, `ui-accept`).

**You design the program.** Components, records, words, constants, data tables and how you split the work are
your choice, except for the items in the next section. A hidden suite grades your file **only by playing it**:
it presses keys, reads the UI box tree that Kiln lays out every tick (the text of every label and button in tree
order, which button is focused, which are disabled) and reads a few columns of entity 0. It never calls your
words.

## Fixed (the grader depends on exactly these)

| Item | Exactly |
|---|---|
| Input actions | `ui-up:pressed`, `ui-down:pressed`, `ui-accept:pressed` (Kiln's UI focus keys, `skill/ui.md`). You may declare others; the grader never presses them |
| Font | `font body "fonts/InstrumentSans.ttf" 14` (the only font the grader's compiler has; other sizes of it are fine) |
| Exports | `reset` and `tick`, both `( World -- World )`. The host calls `reset` once, then `tick` once per frame, always with `n = 1`, on a 960 x 540 viewport. `tick` builds the UI (it needs `+Ui`) |
| Columns | a component named `Shop` on entity 0 with (at least) these `i32` fields: |
| `Shop.money` | money, in copper (100 copper = 1 gold) |
| `Shop.bought` | purchases made so far (selling does not lower it) |
| `Shop.bag` | items in the bag |
| `Shop.sort` | 0 sorted by price, 1 by name |
| `Shop.time` | the number of the current tick: 1 during (and after) the first `tick`, 2 after the second, ... |

All the arithmetic is integer (copper). `Shop` may have more fields; add any other components or resources.

## The stock

| Item | Price (copper) | Stock at the start |
|---|---|---|
| Sword | 1250 | 2 |
| Shield | 900 | 1 |
| Potion | 155 | 5 |
| Bow | 1250 | 1 |
| Arrows | 45 | 20 |
| Lantern | 600 | 0 |

The player starts with **3000** copper and an empty bag. The bag holds at most **6** items.

**Current price.** An item's current price is its price, or, once 3 or more purchases have been made
(`bought >= 3`), its price minus a tenth rounded down: `price − price / 10` with integer division (1250 → 1125,
45 → 41, 155 → 140).

**Money as text.** An amount of `c` copper is written `<c / 100>.<c mod 100, two digits>`: 3000 → `30.00`, 1125 →
`11.25`, 36 → `0.36`, 5 → `0.05`.

## The screen

`tick` builds one `panel` (anywhere on screen) holding exactly these boxes, in this order, and nothing else that
has text (no other labels, numbers or buttons):

1. a label `Gold: <money>` (e.g. `Gold: 30.00`)
2. a label `Bag: <items>`: the names of the bag's items in the order they were bought, separated by `, `
   (e.g. `Bag: Bow, Potion, Potion`), or `Bag: empty`
3. a label with the **receipt**: `Welcome` at the start, then the message of the last action (below)
4. six item buttons, one per item, in the current **sort order**, each with the text
   `<name> <current price> x<stock>` (e.g. `Arrows 0.45 x20`, `Lantern 6.00 x0`). An item whose stock is 0 is
   drawn **disabled** (`button-if` with `false`)
5. a button `Sort: price` or `Sort: name` (the current order)
6. a button `Sell`, disabled while the bag is empty

All the buttons are direct children of that panel (no nested containers) and use the same style (the default
`button`, or one theme entry for all), so they are evenly spaced in one column. Kiln's focus then behaves as
`skill/ui.md` describes: nothing is focused until the first `ui-up`/`ui-down`, which focuses the first enabled
button; a move goes to the next enabled button in that direction (none: it stays); `ui-accept` fires the
focused button on that same tick; if the focused button gets disabled, the focus moves to the nearest enabled
button (the one above on a tie). The focus belongs to a **position** in the panel, not to an item: when the order
changes, the focused position may now show another item.

**Sort orders.**
- `price` (the start): items with stock > 0 by current price, lowest first, equal prices by name (A to Z);
  then the items with stock 0, by name.
- `name`: all six by name, A to Z (compare names byte by byte: `Arrows Bow Lantern Potion Shield Sword`).

## Actions

A tick first builds the screen from the state **as it was at the start of the tick** (so what a tick shows
never includes that tick's own action), then applies the button that fired on that tick, if any:

- **An item button** (only fires while enabled): if the bag holds 6 items, the receipt is `Bag full`. Otherwise,
  if money < its current price, the receipt is `Need <current price − money> more` (e.g. `Need 3.50 more`).
  Otherwise it is bought: money − current price, stock − 1, the item goes at the end of the bag together with the
  price paid, `bought` + 1, and the receipt is `Bought <name> for <price paid>` (e.g. `Bought Bow for 12.50`).
- **`Sort: ...`**: switches to the other order. The receipt is unchanged.
- **`Sell`** (only fires while enabled): the **last** item in the bag leaves it; money + half the price paid for
  it, rounded down (`paid / 2`); its stock + 1. The receipt is `Sold <name> for <that amount>` (e.g.
  `Sold Bow for 6.25`). `bought` does not change.

Then `Shop.time` + 1, and the columns show the new state.

`reset`: money 3000, the stock above, empty bag, bought 0, sort by price, receipt `Welcome`, time 0.

## Also

- Your own `test` blocks must pass (the grader runs them). UI words can't run in tests: test the words around
  them (formatting, sorting, buying).
- The grader also plays seeded random key presses and fails a file that produces NaN/infinity, freezes (columns
  unchanged for 120 ticks while the input keeps changing), or is nondeterministic.
