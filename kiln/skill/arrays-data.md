# Arrays, data tables and strings

Use a positive integer constant wherever a literal capacity works. `T[LANES]` and `T[4]` are the same type when `const LANES 4` is in scope. You can qualify imported constants, for example `i32[Track.LANES]`. Decimal, unsigned and hexadecimal integer literals work in simulation code. Shader arrays also accept named capacities using the shader language's decimal integer constants. Expressions, floating-point values, zero and unknown names give K100. `T[*]` still means any capacity in a generic word, and `T[]` is a data table.

```kiln
const LANES 4
resource Run persist { wave:i32 1 bank:i32 6 health:i32[LANES] }
: set-health ( xs:i32[LANES] -- ) +Run  xs Run.set-health ;
test lanes { [ 8 3 5 ] i32[LANES] set-health }  [ Run.health len Run.health cap ]  =>  { 3 4 } ;
```

**Arrays `T[N]`** are fixed-capacity values: a length, then `N` elements of `T` (any number, record, enum or v2/v3 type, or another array). No heap: an array is copied by value like a record, so `>>field` writes and named inputs work as usual. Its slots are its length then every element, flattened. **Costs:**

- **A resource field** (`resource Grid { cells:i32[256] }`) is used in place. `R.f k at` and `R.f len` are one bounds check and one load; `R.f k v set R.set-f`, `R.f v push R.set-f`, `R.f k swap-remove R.set-f` and `R.f clear R.set-f` (the write-back word right after) store only what changes; `each-in`/`find`/`count`/`sum`/`index-of` are loops over memory. `R.f :> xs` names the field without copying it; it is copied (where it was named) only if something that may write memory comes before a later read of `xs`. An element that is an array, or a record holding one, is read in place too (`G.m i at j at`, `G.rows i at .cells`). Anything else copies it: passing it to a word, `pop`, a stack shuffle, `set` not followed by its write-back word.
- **A value** (a word input, a name, a component in a system, a record field, an element): `at` and the loops are a select per element up to 8 elements, and one `br_table` jump plus a loop above 8; naming it or reading a field of it doesn't copy it. Building a new array (`set push pop swap-remove`, a word's input or output) moves `1 + N × slots(T)` values, as does a system loading an array component.
- **Limits:** `N × slots(T)` is at most 256 (K100). A **resource field** may hold up to **4096** values (a 64 × 64 grid); it can only be used in place as above, and anything that would copy it is K100 (so it can't be a word input, a component or a record field). Bigger constant data belongs in a data table.

- `T[N]` alone pushes an empty array; `[ 1 2 3 ] i32[4]` is a literal (the quotation only pushes elements, at most `N`).
- Elements at or past `len` are always zero, so equal arrays compare equal in tests and hash the same.
- A word you define with one of these names (cubes.kiln has its own `push`) shadows the array word.

| Word | Signature |
|---|---|
| `len` / `cap` | `( A -- i32 )` (`cap` on arrays only) |
| `at` | `( A i32 -- T )`; an index outside `0..len-1` is K204 |
| `set` | `( A i32 T -- A )`; K204 outside `0..len-1` |
| `push` / `pop` | `( A T -- A ) !Full` / `( A -- A T ) !Empty` |
| `clear` | `( A -- A )` |
| `swap-remove` | `( A i32 -- A )`: the last element fills the hole (order is not kept); K204 outside `0..len-1` |
| `index-of` | `( A T -- i32 )` first index whose element equals T (f32 compares like `f=`), else -1 |
| `sum` | `( A -- T )` for i32/u32/f32 elements |
| `arr [ q ] each-in` | `q` is `( ..a i32 T -- ..a )`: index and element, for k < len; it may update values below (an accumulator) |
| `arr [ pred ] find` / `count` | `pred` is `( T -- bool )`; `find` gives the first index or -1, `count` how many hold |

`A` is the array type or a component alias of one (`component Bag Kind[4]`; `push` on a `Bag` gives a `Bag`). Data tables `T[]` take `len at each-in find count sum index-of` too, and are read-only (K101 for `set push pop clear swap-remove cap`).

```kiln
record Item { id:i32 qty:i32 }
component Bag Item[4]                               # columns Bag.len Bag.0.id Bag.0.qty ... Bag.3.qty

: add ( b:Bag it:Item -- Bag )  [ b it push ] Full [ b ] catch ;   # a full bag keeps what it has
: qty-of ( b:Bag id:i32 -- i32 )
  b [ .id id i= ] find :> k
  k 0 i<  [ 0 ]  [ b k at .qty ]  if ;
: total ( b:Bag -- i32 )  0 b [ :> it drop  it.qty i+ ] each-in ;
: drop-first ( b:Bag -- Bag )  b len 0 i>  [ b 0 swap-remove ]  [ b ]  if ;

test add-one     { Item[4] Bag  7 2 Item }  [ add ]  =>  { [ 7 2 Item ] Item[4] Bag } ;
test qty-found   { [ 7 2 Item  9 5 Item ] Item[4] Bag  9 }  [ qty-of ]  =>  { 5 } ;
test qty-missing { [ 7 2 Item ] Item[4] Bag  3 }  [ qty-of ]  =>  { 0 } ;
test total-7     { [ 7 2 Item  9 5 Item ] Item[4] Bag }  [ total ]  =>  { 7 } ;
test drop-it     { [ 7 2 Item  9 5 Item ] Item[4] Bag }  [ drop-first ]  =>  { [ 9 5 Item ] Item[4] Bag } ;
test ops         { [ 3 1 2 ] i32[4] }  [ :> a  a len  a cap  a 1 at  a sum  a 2 index-of ]  =>  { 3 4 1 6 2 } ;
test pop-it      { [ 3 1 ] i32[4] }  [ [ pop ] Empty [ 0 ] catch ]  =>  { [ 3 ] i32[4] 1 } ;
```

```kiln expect=K103
: add ( a:i32[4] x:i32 -- i32[4] )  a x push ;      # push can fail: declare !Full or catch it
```

**Faults.** A bad index is a bug, not a game condition, so it is a runtime fault rather than a typed fail: `at`/`set`/`swap-remove` with an index outside `0..len-1` trap in **every** build (debug and release) with `{"error":"K204 out-of-range","word":"qty-of","op":"at","index":4,"len":2,"at":{"line":5,"col":30}}`, read from the exported `fault.range`/`fault.index`/`fault.len` globals like K201 (`src/contracts.ts` `fault()`). A failing test reports it; after a trap, restore a snapshot. A full or empty array is a game condition: `push` raises the built-in error `Full`, `pop` raises `Empty`; catch them or declare `!Full`/`!Empty`.

**State.** An array in a component (or a record in one) is ordinary columns, so snapshots, `hash` and hot reload include its contents. When hot reload changes an array's capacity, the elements match by name (`Bag.0`, `Bag.1`, ...), so the first `min(old, new)` are kept, and `len` is cut to the new capacity; the report lists the removed or added element columns, the converted `len` column (`lossless: false` when an entity lost elements) and a warning. Props can't generate arrays yet (K100): generate the elements and build the array in the quotation. A **resource** field can be an array too (`resource Log { seen:i32[8] total:i32 }`): `Log.seen ( -- i32[8] )` and `Log.set-seen ( i32[8] -- )` read and write the whole array, which starts empty and lives in the snapshot state block as slots `Log.seen.len`, `Log.seen.0`, ...; a capacity change keeps a prefix the same way.

**Data tables `T[]`** are constant rows, loaded at compile time into a read-only part of memory: not state (not in snapshots, the hash or migration), part of the code. Rebuilding or hot reload (`kiln_reload`, `bun run dev` also watches `.json .csv .tmj`) picks up changed data. The name pushes the table; read it with the array words. Rows hold f32 i32 u32 bool, enums without payloads (by variant name), `Str`, and records/v2/v3 of those.

```
data waves  Wave[]  { 3 0.5  5 0.25 }                        # literal: each row's values in field order (f32 needs the dot)
data path   v2[]    "levels/path.json"                        # JSON array of rows: objects by field name ({"x":1,"y":2}); v2/v3 also [1, 2]
data items  Item[]  "items.csv"                               # CSV: a header of leaf names (pos.x,pos.y,kind; one column "value" for scalar rows)
data ground i32[]   tiled "levels/one.tmj" "ground"           # Tiled tile layer (CSV format, not infinite): gids row-major, plus consts ground-width ground-height
data spawns Spawn[] tiled "levels/one.tmj" "spawns"           # Tiled object layer: one record per object
data level  v3[]    mesh "levels/level.glb"                   # a glTF binary's triangles: 3 corners per triangle (Physics.fixed-mesh)
```

Tiled objects fill a record's fields by name: `x y width height rotation id` from the object; a v2 named `pos` takes (x, y) and one named `size` (width, height); `name`, and `type`/`kind`/`class` (the object's class) go to an enum (by variant name) or a `Str`; any other field is a custom property of that name. Tile gids lose Tiled's flip bits; 0 is an empty cell. Tilesets, drawing layers and tile collision: `skill/tiles.md`. A `mesh` table must be `v3[]`: every triangle of the file's default scene (node transforms applied, mirrored nodes rewound), three corners each, counter-clockwise from the front; a level collider for `Physics.fixed-mesh` (`skill/physics.md`). Paths are relative to the `.kiln` file. Malformed data is **K114 bad-data**, with `data: { file, line }` pointing into the data file (or the `.kiln` line of a literal). A component can't hold a table or a `Str` (K101): store the row index.

```kiln
enum Kind { Coin | Slime }
record Wave { count:i32 delay:f32 }
record Line { who:Str says:Str }
data waves Wave[] { 3 0.5  5 0.25  8 0.125 }
data lines Line[] { "Ada" "The bridge is out."  "Bo" "Then we swim." }

: wave-count ( k:i32 -- i32 )  waves k at .count ;
: total ( -- i32 )  0 waves [ :> w drop  w.count i+ ] each-in ;
: first-quick ( -- i32 )  waves [ .delay 0.3 f< ] find ;
test second     { 1 }  [ wave-count ]  =>  { 5 } ;
test all        { }  [ total ]  =>  { 16 } ;
test quick      { }  [ first-quick ]  =>  { 1 } ;
test rows       { }  [ waves len  lines len ]  =>  { 3 2 } ;
test same-who   { lines 0 at .who  lines 1 at .who }  [ i= ]  =>  { false } ;
```

```kiln expect=K114
data path v2[] { 1.0 2.0  3.0 4 }    # K114: y = 4 is not an f32 (data: { file: "(inline)", line: 1 })
```

**Strings.** `Str` is a `u32` handle into the program's string table (`compile().strings`, index = handle - 1; 0 = none). Strings come only from data tables (a `"quoted"` literal in a `data { }` block, a JSON/CSV string, a Tiled name or class), for dialogue and names; handles compare with `i=`. `text ( Str -- Text )` turns one into a `Text` to show or build on (`skill/text.md`): `lines 0 at .says text label`, `lines 0 at .who text ": " concat`.

**Buffers: megabytes of scratch data.** Arrays stop at 256 values (4096 in a resource) and are state. For data a host hands in or reads out in bulk (a file to decode, pixels to compose), the built-in **`buffers`** handler gives a device numbered buffers in the module's own memory, after everything else. `layer Host  Buf 16 buffers ;` reserves 16 MiB (1..1024; the memory stays fixed-size). The device declares any of these ports, by name and shape (another is K100):

| Port | Signature |
|---|---|
| `alloc` | `( slot:i32 n:i32 bytes:i32 -- )`: slot 0..63 now holds n zeroed elements of 1 (u8) or 4 (i32) bytes; its block is reused when it fits, else taken from the space |
| `read` / `write` | `( slot i -- v )` / `( slot i v -- )`; a byte reads 0..255 and stores the low 8 bits |
| `read-f32` / `write-f32` | `( i32 i32 -- f32 )` / `( i32 i32 f32 -- )` access a four-byte element as a float. Both trap on byte buffers. Integer and float reads share the same bits. |
| `length` / `clear` | `( slot -- n )` / `( slot -- )` (zero every element) |

An index outside `0..length-1`, a slot past 63, a size other than 1 or 4, or a full space traps: a bug, like K204. **Not state**: snapshots, the hash, replays and hot reload never see buffers, so keep anything a tick depends on in components and resources. Each test starts with every slot empty. Host side: the exported global `buffers` is the slot table's address (16 bytes a slot: `addr len size cap`) and `buffers_alloc(slot, n, bytes)` allocates, so a host writes a file in, or reads pixels out, with no call per element (`runtime/canvas2d.ts` `Raster`; std/raster decodes GIF stacks this way).

```kiln
device Buf { alloc ( i32 i32 i32 -- ) read ( i32 i32 -- i32 ) write ( i32 i32 i32 -- ) length ( i32 -- i32 ) }
layer Host  Buf 1 buffers ;
const PIXELS 0
: fill-row ( width:i32 ink:i32 -- ) +Buf  PIXELS width 4 Buf.alloc  width [ :> x  PIXELS x ink Buf.write ] times ;
: brightest ( -- i32 ) +Buf  0 PIXELS Buf.length [ :> x  PIXELS x Buf.read nmax ] times ;
test row { } [ 8 0x40 fill-row  PIXELS 7 Buf.read  brightest  PIXELS Buf.length ] => { 64 64 8 } ;
test bytes { } [ 1 2 1 Buf.alloc  1 0 257 Buf.write  1 0 Buf.read ] => { 1 } ;
```

```kiln expect=K100
device Buf { size ( i32 -- i32 ) }
layer Host  Buf 1 buffers ;
```

Example: `examples/collections/walker.kiln` (a walker follows `levels/path.json`, slows on the mud tiles of a Tiled map and collects the objects placed on its object layer into a `Kind[4]` bag); `examples/collections/make-level.ts` writes the map.
