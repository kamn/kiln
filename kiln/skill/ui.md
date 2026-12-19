# UI words

Read this to build menus and HUDs: `ui` words, containers, labels, buttons, bars, themes, keyboard/gamepad focus, and `kiln check --ui`.

Immediate mode, laid out and hit-tested inside wasm. Needs a baked font (`fonts/X.sdf.json`, made by `bun run fonts`) for text. `button` needs input actions named exactly `ui-point:point` and `ui-click:pressed` (mouse, touch), or `ui-accept:pressed` (keyboard, gamepad), or both.

```kiln
font body "fonts/InstrumentSans.ttf" 14
theme Hud
  panel         bg 0x101214d9  radius 6  pad 12  gap 6
  label         fg 0x9aa1a8ff  font body
  button        bg 0x2a47c9ff  fg 0xffffffff  radius 4  pad 6 14  font body
  button:hover  bg 0x3a57d9ff
;
input Pad { ui-point:point  ui-click:pressed }
component Vel v3

ui hud ( -- bool ) +Ui
  [ [ "Cubes" label  entity-count number ] hbox
    "Burst" button ] panel
  top-left 16.0 place ;

system burst ( v:Vel -- Vel )  v 22.0 >>y ;
: tick ( World -- World ) +Ui  hud [ [ burst ] each ] when ;
export tick
```

- Containers: `[ ... ] vbox`, `[ ... ] hbox`, `[ ... ] panel` (a vbox with the panel style), `[ ... ] margin` (a vbox whose theme `pad` is the margin, default 8), `[ ... ] center` (children keep their size and are centred both ways), `n [ ... ] grid` (n columns, from the stack; every cell is as wide as the widest child and as tall as the tallest, and cells stretch to share the grid's size evenly). In vbox, hbox, panel and margin, children stretch across.
- Leaves: `label ( Text -- )`, `number ( i32 -- )`, `button ( Text -- bool )` (true on the tick after a click; answers from last tick's layout), `button-if ( Text bool -- bool )` (false: drawn `:disabled`, never fires, can't take focus), `bar ( f32 -- )` (a progress bar, the fraction clamped to 0..1: theme `bg` is the track, `fg` the fill, `size` its minimum size, default 120 8). Root placement: `place ( Anchor f32 -- )` with anchors `top-left top top-right left center right bottom-left bottom bottom-right`. `ui-frame ( -- i32 )`.
- Size flags, on the box just built (a leaf, or a container right after its `]`): `fill` makes a root box take the viewport less the `place` margin, and a child of `center` stretch across; `expand` gives the box an equal share of its vbox's or hbox's leftover space. `center` after a quotation is the container; alone it is the anchor.
- All need `+Ui` (no layer entry). A label's `Text` can be a literal, `text` of a `Str`, or built at runtime: `"Score: " s fmt-int concat label` (`skill/text.md`).
- Theme selectors: `panel vbox hbox grid margin center label number button bar`, the button states `button:hover :focus :pressed :disabled`, and variations: `heading is label font big` makes a new word `heading` that builds a label with that style (any kind can be a base, also an earlier variation; a button variation also gets `name-if`). A variation can't share a name with a word (K100). Properties: `bg fg` (0xRRGGBBAA), `border width 0xRRGGBBAA`, `radius`, `pad y [x]`, `gap`, `font`, `size w h` (minimum size). States take only `bg fg border`, and combine: disabled over pressed over focus over hover. Defaults: `button:focus border 2 0xffd166ff`, `:pressed` darker, `:disabled` grey. One theme per module.
- **Focus.** Buttons are focusable. Declare `ui-up:pressed ui-down:pressed ui-left:pressed ui-right:pressed ui-accept:pressed` (exactly these names) in an `input`. Nothing is focused until the first move: then the first button (tree order) is. A move picks the nearest focusable box whose centre lies in that direction, by last tick's rects: distance along the direction plus 2× the gap across it. Ties go to the first in tree order. No wrap: at the edge, focus stays. A diagonal press moves vertically. `ui-accept` fires the focused button on that tick, as a click does, after the tick's move. Hover (pointer) and focus (keys) show together. A click doesn't move the focus. A fired button shows `:pressed` for 8 UI frames.
- The focus is the focused box's id, a hash of its tree path (root number, child positions), not its text. It lives in the UI state, so snapshots, the state hash and hot reload keep it. If the focused box isn't built on a tick, focus moves to the focusable box nearest its last centre at the end of that tick (a new menu that replaces an old one gets the focus near where it was). If no focusable box is left, focus waits for one.
- An export that needs `+Ui` runs one UI frame per call, focus moves included; an export that needs a `draw-list` device also draws the UI.
- UI words can't be run in Kiln `test` blocks; test the logic around them as plain words, and the UI headless from TypeScript (`test/ui.test.ts` scripts `ui-down`/`ui-accept` presses) or with `kiln_step` + `kiln_ui`.
- `kiln check f.kiln --ui [--viewports 1280x720,360x640] [--ticks 3] [--entities 1]` runs the program headless at each viewport, no input, and reports **K205** (a box's text, or a child box, is wider or taller than the box) and **K206** (a box outside the viewport). It sees only the UI those ticks show.

```kiln
font body "fonts/InstrumentSans.ttf" 16
font big  "fonts/InstrumentSans.ttf" 28
theme Menu
  heading is label  font big
  button:focus      border 2 0xffd166ff
  bar               fg 0x5fd197ff  size 120 8
;
input Pad { ui-point:point  ui-click:pressed  ui-up:pressed  ui-down:pressed  ui-left:pressed  ui-right:pressed  ui-accept:pressed }
component Volume i32

: louder ( v:i32 up:bool -- i32 )  up v 10 i< and [ v 1 i+ ] [ v ] if ;
ui options ( v:i32 -- bool bool ) +Ui
  [ "Options" heading
    2 [ "Volume" label  v i>f 10.0 f/ bar ] grid
    "Louder" button
    "Online" false button-if drop
    "Back" button ] panel  center 0.0 place ;
system menu ( v:Volume -- Volume ) +Ui  v options drop :> up  v up louder Volume ;
: tick ( World -- World ) +Ui  [ menu ] each ;
export tick

test louder-caps  { 10 true }  [ louder ]  =>  { 10 } ;
test louder-up    { 3 true }   [ louder ]  =>  { 4 } ;
```

```kiln expect=K100
font body "fonts/InstrumentSans.ttf" 16
theme T  label:focus border 2 0xffd166ff ;
ui m ( -- ) +Ui  "Hi" label ;
```
