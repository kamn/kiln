# Tile maps: tilesets, tile layers and `std.tiles`

A 2D tile game has three parts: a **tileset** (an image cut into tiles), **layers** (grids of gids, from a Tiled map or your own arrays) drawn by the host, and **collision** in Kiln (`use std.tiles`). World units are pixels, y grows downwards (Tiled's convention); cell (c, r) covers `c*ts <= x < (c+1)*ts`, `r*ts <= y < (r+1)*ts`.

```
asset terrain tileset "art/tiles.png" 16 16       # an image cut into 16 x 16 tiles, row by row: gid 1 is the top-left tile
asset terrain tileset "levels/one.tmj"            # the map's first tileset (embedded, or an external .tsj): image, tile size, firstgid, margin, spacing
asset terrain tileset "levels/terrain.tsj"        # a Tiled tileset file
data info TileInfo[] tileset "levels/one.tmj"     # one row per gid (row 0 = empty cell): each field is the tile's custom property of that name
```

- A tileset asset is an image asset (same `Asset` handle; `compile().assets` adds `tileset: { tw, th, firstgid, margin, spacing, columns }`). A missing or unusable file (no tileset, an image-collection tileset, a non-JSON external tileset) is **K124 bad-asset** with `file`.
- `data T[] tileset "..."` rows are a record of scalars, payload-free enums and `Str`. A field named `class`, `type` or `kind` falls back to the tile's class when there is no property of that name; a tile without the property gives 0 (`false`, the first enum variant, the empty `Str`). Bad values are K114 like any table.
- Tile layers are `data ground i32[] tiled "levels/one.tmj" "ground"` (`skill/arrays-data.md`): **Tiled's flip bits are dropped at import**, so a flipped tile in the map draws and collides unflipped. Flip bits you set yourself on a drawn gid (`TILE-FLIP-H TILE-FLIP-V TILE-FLIP-D` from std.tiles, with `xor` on a `u32`) are drawn.

**Drawing** (`Kiln.render.kinds.tiles` in `runtime/kinds/tiles.ts`): ordinary `draw-list` ports, recognised by shape, names are yours.

| Port shape | Draws |
|---|---|
| `layer ( i32[] i32 Asset v2 v2 -- )` | a whole layer: the table, its width in cells, the tileset, the layer's top-left in the world, parallax (x, y): 1.0 moves with the world, 0.5 half as far (a background), 0.0 fixed to the screen |
| `chunk ( i32[N] i32 Asset v2 v2 -- )` | the same with an **array** as the map (N ≤ 256 cells, inline in the record): a mutable part of a map in a resource or a component |
| `tile ( Pos u32 Asset -- )` | one tile, top-left at Pos (interpolated when Pos is); the gid may carry flip bits |
| `view ( Eye f32 -- )` on its own device | the camera: the world point at the canvas centre and the world height the canvas shows (the last record wins) |

The host renders only the cells inside the view, in draw-list order, one instanced draw per run of records that share a tileset; texels are fetched exactly (no filtering, no bleeding between tiles) and the camera snaps to whole canvas pixels. Rendering reads the draw list only, so it never changes the state. `kinds.tiles({ ports: ["Screen.layer", "Screen.chunk", "Screen.tile"], camera: "Camera.view", records: layout.records, assets })`.

**Mutable maps.** A data table is read-only. Keep the cells a game changes (breakable blocks, doors) in an array of at most 256 cells (a 16 × 16 chunk) in a resource, draw it with a `chunk` port at its origin, and have your kind word read the array first and the table elsewhere. A bigger changing area is several chunks (several resource fields or entities, one record each). A resource array field is indexed in place (one load, `skill/arrays-data.md`) and may hold 4096 values (a 64 × 64 chunk).

**Collision: `use std.tiles`.** You say what a cell is with a quotation `kind ( c:i32 r:i32 -- TileKind )`; the words never see your tables, so the same words work for data tables, chunks, or plain code.

| Words | Signature |
|---|---|
| `enum TileKind` | `Open Solid OneWay` |
| `tile-at` | `( map:i32[] w:i32 c:i32 r:i32 -- i32 )` the gid, 0 outside the layer |
| `tile-cell` / `tile-span` | `( x ts -- i32 )` floor(x / ts) / `( p size ts -- first last )` the cells a box covers on one axis |
| `tile-blocks?` | `( k:TileKind down:bool -- bool )` Solid always, OneWay only moving down |
| `tile-move` | `( pos:v2 size:v2 vel:v2 ts:f32 kind:[ i32 i32 -- TileKind ] -- v2 v2 i32 )` new top-left, vel with blocked components zeroed, hit flags |
| `tile-grounded? tile-bumped? tile-walled?` | `( flags -- bool )` hit down / up / left or right |
| consts | `TILE-HIT-LEFT 1 TILE-HIT-RIGHT 2 TILE-HIT-UP 4 TILE-HIT-DOWN 8`, `TILE-SWEEP 16`, `TILE-EPS 0.015625`, `TILE-FLIP-H/V/D` |

- **Algorithm:** move x first (against the rows the box covers at its old y), then y (against the columns at its new x). Each axis is a sweep: every column (row) the leading edge enters in this call is checked in order, nearest first, and the box stops flush against the first that blocks. So **nothing tunnels** at any speed up to `TILE-SWEEP` tiles per axis per call (a longer move is cut to that).
- `vel` is this call's displacement (pixels per tick). For a per-second velocity pass `vel dt v2.scale` and scale the result back.
- **OneWay** stops only a box moving down whose bottom was at or above the tile's top before the move: it never stops a box moving up or sideways, and a box already inside it falls through. Drop-through is yours: return `Open` for OneWay cells while "down" is held.
- **Touching:** a box flush against a tile does not overlap it; distances under `TILE-EPS` (1/64) count as touching, so a box resting at `r*ts - h` after f32 rounding still rests and walks. A cell the box already overlaps never blocks it (a box spawned inside a wall walks out). Corners: moving diagonally into a corner stops both axes (flags 10 = right + down).
- **Determinism:** plain f32 arithmetic and bounded loops (`times`), so the same inputs give the same bits on every host. `kind` is inlined (4 copies per `tile-move` call site).

```kiln
use std.tiles
record TileInfo { kind:TileKind }
data info TileInfo[] tileset "examples/tiles/levels/level.tmj"     # gid -> the tile's "kind" property
data ground i32[] tiled "examples/tiles/levels/level.tmj" "ground"
asset art tileset "examples/tiles/levels/level.tmj"
device Screen { layer ( i32[] i32 Asset v2 v2 -- ) }
layer Host  Screen draw-list ;

: kind-at ( c:i32 r:i32 -- TileKind )
  ground ground-width c r tile-at :> g  g info len i<  [ info g at .kind ]  [ Open ]  if ;
: fall ( p:v2 v:v2 -- v2 v2 i32 )  p 12.0 14.0 v2 v 16.0 [ kind-at ] tile-move ;
: draw ( World -- World ) +Screen  ground ground-width art 0.0 0.0 v2 1.0 1.0 v2 Screen.layer ;
export draw

test grass-solid { 1 11 }  [ kind-at ]  =>  { Solid } ;
test lands       { 32.0 158.0 v2  0.0 6.0 v2 }  [ fall ]  =>  { 32.0 162.0 v2  0.0 0.0 v2  TILE-HIT-DOWN } ;
test plank-from-below { 130.0 130.0 v2  0.0 -6.0 v2 }  [ fall ]  =>  { 130.0 124.0 v2  0.0 -6.0 v2  0 } ;
```

```kiln expect=K124
asset terrain tileset "levels/missing.tmj"
: t ( -- Asset )  terrain ;
```

Not supported: Tiled flip bits in imported layers (dropped), more than one tileset per map (gids of a second tileset draw nothing and their `tileset` rows aren't read), image-collection tilesets, animated tiles, isometric/hexagonal maps, infinite maps, slopes, layer opacity/tint, a moving platform carrying the box. Full example: `examples/tiles/tiles.kiln` (page `docs/kiln-tiles.html`); the eval's platformer rewritten on these words: `eval/reference/alt/platformer-tiles.kiln`.
