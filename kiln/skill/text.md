# Text and formatting

A **`Text`** is bytes in memory (a pointer and a length, two i32 slots). It comes from a string literal (`"Score: "`, in any word), from `text ( Str -- Text )` of a data string, or is **built at runtime** with the words below. `label`, `button` and `button-if` take any Text, and a built label is measured and drawn like a literal with the same bytes. `use std.text` adds formatting and comparing on top (`skill/modules-std.md`).

| Word | Signature |
|---|---|
| `"..."` | `( -- Text )` a constant |
| `concat` | `( a b -- Text )` a then b |
| `text-push` | `( t c:i32 -- Text )` t and one byte (`48` is `0`, `32` a space) |
| `text-slice` | `( t start n -- Text )` a view of n bytes from start, clamped to t (no copy) |
| `text-at` / `text-len` | `( t i -- i32 )` the byte, -1 outside 0..len-1 / `( t -- i32 )` |
| `fmt-int` | `( i32 -- Text )` decimal, `-` for negatives (`-2147483648` too) |
| `fmt-fixed` | `( x:f32 d:i32 -- Text )` exactly d decimals (d clamped to 0..9) |

**Where the bytes live.** Literals are constants in the module. Built text is written to an **8 KB per-frame scratch** buffer after everything else in memory, at a cursor that goes back to its start when a UI frame begins (an export that needs `+Ui`; in a program without UI, every export) and at the start of each test or prop side. So built text lives exactly one frame: long enough for the labels laid out at the end of the export and for a separate `draw` export, and no longer, which keeps it out of the state (snapshots, the hash and hot reload never see it). A Text can't be stored: `Text` isn't a type a component, record or resource can hold. Store the number; format it again next frame.

**Building is cheap.** Nothing below the cursor is ever written, so a Text never changes once made. When a Text ends exactly at the cursor (it was the last thing built), `concat` and `text-push` append in place instead of copying it, so `"Score: " s fmt-int concat " pts" concat` copies each byte once. When the scratch is full, building truncates instead of trapping: `text-push` returns its Text unchanged, `concat` gives a and as much of b as fits (a itself when even a copy of a doesn't fit), `fmt-int`/`fmt-fixed` give "". A HUD uses a few hundred bytes a frame.

**Formatting rules** (the same bytes on every host; no locale):
- `fmt-int`: `-` then the digits, no separators (`fmt-group` adds them).
- `fmt-fixed` prints the **exact value of the f32**, rounded to d decimals, **ties away from zero** (the rule of JS `toFixed`; checked against it on 20,000 values): `2.5 0` → `3`, `0.125 2` → `0.13`, `0.1 9` → `0.100000001` (the f32 nearest 0.1). A value that prints as zero has no sign (`-0.001 2` → `0.00`). Large values print every digit, never an exponent (`3.4e38` has 39). NaN is `nan`, the infinities `inf` and `-inf`. It works on the f32's bits with 64-bit integer arithmetic, so no float rounding sneaks in.
- `fmt-percent` multiplies by 100 in f32 first, so `0.425 1` is `42.5%` and a fraction that isn't exact in f32 can land on the other side of a tie.
- Bytes are drawn as ASCII 32..126; anything else draws as `?`.

**Tests compare Text by content**: a test side that leaves a Text gives its FNV-1a hash and length, so `=> { "Score: 42" }` passes for a built "Score: 42" wherever its bytes are (a failure prints those two numbers).

```kiln
use std.text
: score-line ( s:i32 -- Text )  "Score " s fmt-group concat ;
: clock ( ticks:i32 -- Text )  ticks i>f 60.0 f/ fmt-time ;               # 60 ticks a second
test score    { 1234567 }  [ score-line ]  =>  { "Score 1,234,567" } ;
test clock-it { 3725 }  [ clock ]  =>  { "01:02" } ;
test fixed    { 3.14159 2 }  [ fmt-fixed ]  =>  { "3.14" } ;
test tie      { 0.125 2 }  [ fmt-fixed ]  =>  { "0.13" } ;
test pct      { 0.425 1 }  [ fmt-percent ]  =>  { "42.5%" } ;
test template { "Wave %d of %d" 3 10 }  [ fmt-args ]  =>  { "Wave 3 of 10" } ;
test padded   { "%02d:%02d" 4 7 }  [ fmt-args ]  =>  { "04:07" } ;
test bytes    { "ab" }  [ 99 text-push :> t  t text-len  t 2 text-at ]  =>  { 3 99 } ;
test compare  { "Ada" "Bo" }  [ text< ]  =>  { true } ;
```

In a UI word:

```
ui hud ( score:i32 secs:f32 acc:f32 -- ) +Ui
  [ "Score " score fmt-group concat label
    secs fmt-time label
    acc 1 fmt-percent label ] panel  top-left 12.0 place ;
```

Example: `examples/text/hud.kiln` (a HUD with a formatted score, time and hit rate, and a leaderboard sorted with `sort-by-desc`, names from a `Str` table).
