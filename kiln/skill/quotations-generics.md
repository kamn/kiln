# Quotations as values, inline words, generic words

Read this when a word takes or stores a quotation (`call dip keep bi tri bi* bi@ v2.bi`, `q:[ i32 -- i32 ]` inputs), or should work for several number types (`N:num`) or array capacities (`T[*]`). Combinators like `if`/`when`/`each` and the bounded loops are in `SKILL.md`.

## Quotation values: `call dip keep bi tri bi* bi@ v2.bi`

A quotation that isn't a built-in combinator's argument is pushed as a value. It has no wasm representation: its type is `quot@line:col` (where it was written), it can be `dup`ed, `drop`ped, `swap`ped, bound with `:>` and passed to an inline word, and a combinator that runs it **inlines its body right there**, with the named values in scope where it was written. No closures, no heap: every quotation is resolved at compile time. Its needs and fails become the needs and fails of the word it is inlined into.

| Word | Effect | Runs |
|---|---|---|
| `call` | `( ..a q -- ..b )` | q |
| `dip` | `( ..a x q -- ..b x )` | q with x set aside, then pushes x back |
| `keep` | `( ..a x q -- ..b x )` | q on x, then pushes x again |
| `bi` / `tri` | `( x p q -- ..a ..b )` | p on x, then q on x (`tri`: p q r) |
| `bi*` | `( x y p q -- ..a ..b )` | p on x, q on y |
| `bi@` | `( x y p -- ..a ..b )` | p on x, then p on y |
| `v2.bi` | `( V p q -- V )` | p maps x, q maps y, each exactly `( f32 -- f32 )`; keeps V's type (`Pos` stays `Pos`) |

**`dip` and the shuffle ban.** `dip` is not a shuffle: it never reorders values, it runs a quotation with the top value set aside and puts it back, like a scope. `keep bi tri bi* bi@` are built from the same move. Deep shuffles stay banned (K105): when you need a value twice or in another order, name it.

```kiln
: area      ( r:f32 -- f32 )       r [ ] [ ] bi f*  3.0 f* ;          # r r f* 3.0 f*
: add-under ( a:i32 b:i32 -- i32 i32 )  a b [ 10 i+ ] dip ;            # 10 added to a, b untouched
: inc-keep  ( a:i32 -- i32 i32 )   a [ 1 i+ ] keep ;                   # a+1 a
: squares   ( a:f32 b:f32 -- f32 f32 )  a b [ dup f* ] bi@ ;
: tweak     ( a:f32 b:f32 -- f32 f32 )  a b [ 1.0 f+ ] [ 2.0 f* ] bi* ;
: wrap-xy   ( v:v2 -- v2 )  v [ 320.0 fmod ] [ 180.0 fmod ] v2.bi ;
: thrice    ( x:i32 -- i32 )  [ 3 i* ] :> q  x q call q call ;          # a stored quotation, run twice
test area-2    { 2.0 }        [ area ]       =>  { 12.0 } ;
test under-it  { 1 2 }        [ add-under ]  =>  { 11 2 } ;
test keep-it   { 1 }          [ inc-keep ]   =>  { 2 1 } ;
test squares-2 { 2.0 3.0 }    [ squares ]    =>  { 4.0 9.0 } ;
test tweak-it  { 2.0 3.0 }    [ tweak ]      =>  { 3.0 6.0 } ;
test wrap-it   { 330.0 -10.0 v2 }  [ wrap-xy ]  =>  { 10.0 -10.0 v2 } ;
test thrice-it { 2 }          [ thrice ]     =>  { 18 } ;
test call-lit  { }            [ 1 [ 2 i+ ] call ]  =>  { 3 } ;
```

## Inline words: quotation inputs `q:[ ins -- outs ]`

A word may take a quotation as an input, written `q:[ i32 -- i32 ]` (a quotation type: input types, `--`, output types). Such a word has no function of its own: its body is checked once, with `q` standing for any quotation of that type, and then **inlined at every call site** with the caller's quotation, which is checked against the declared type when it runs.

- Pass the quotation literally before the call (`x [ 2 i* ] twice`) or as a stored value (`x q twice`).
- The quotation's needs and fails belong to the caller; the inline word declares only its own.
- An inline word can't recurse (K100), be exported, return a quotation, or be a system (K101); contracts on it are K100.
- `if` and `when` take literal quotations only: a branch can't choose between two stored quotations (they are compile-time values). Run the chosen one inside a literal branch: `b [ p call ] [ q call ] if`.

```kiln
device Rng { unit ( -- f32 ) }
layer Host  Rng arg ;
: twice ( x:i32 q:[ i32 -- i32 ] -- i32 )  x q call q call ;
: on-both ( a:f32 b:f32 f:[ f32 -- f32 ] -- f32 f32 )  a f call  b f call ;
: jitter ( x:f32 -- f32 ) +Rng  x x [ Rng.unit f+ ] on-both f+ ; # the quotation's +Rng is jitter's need
: add-k ( x:i32 k:i32 -- i32 )  x [ k i+ ] twice ;                # the quotation reads k from add-k's scope
test twice-dbl  { 3 }  [ [ 2 i* ] twice ]  =>  { 12 } ;
test add-k-it   { 1 5 }  [ add-k ]  =>  { 11 } ;
test on-both-it { 1.0 2.0 }  [ [ 10.0 f* ] on-both ]  =>  { 10.0 20.0 } ;
```

```kiln expect=K101
: twice ( x:i32 q:[ i32 -- i32 ] -- i32 )  x q call q call ;
: bad ( -- i32 )  1 [ drop 1.5 ] twice ;    # the quotation must be [ i32 -- i32 ]; this one leaves f32
```

## Generic words: type variables `N:num`

A word can be generic over number types: use a **type variable** as a type in the signature and declare its kind after the signature, next to `+Needs` and `!Fails`.

```
: clamp ( x:N lo:N hi:N -- N ) N:num  x lo nmax hi nmin ;
```

- Kinds: `num` (i32 u32 f32), `int` (i32 u32), `any` (any value type). The variable must be the type of at least one input (K100).
- **Each call binds the variable** from its inputs: `num`/`int` bind the number type underneath (an `Hp` i32 component binds `i32`; the result is then `i32`), `any` binds the exact type. All inputs of one variable must agree (`1.0 0 2 clamp` is **K125 type-constraint**: N is f32 from the first input, i32 from the second); a type outside the kind is K125 too.
- The body is checked once, with N as an opaque type, then **compiled once per binding** (`clamp<f32>`, `clamp<i32>`) on first use: monomorphized, no runtime cost, and an unused generic word emits nothing. `f+`/`i+` reject N (K101); inside a generic body use the generic number words below.
- The variable's name converts a number to it: `0 N`, `2 N n/`, `0.5 N` (f32 → int truncates and saturates like `f>i`). Only for `num`/`int` variables.
- Built-ins stay typed (`fclamp`, `i+`, ...). A generic word can take a quotation too (`( x:N q:[ N -- N ] -- N ) N:num`); it is then inlined. Contracts on generic words are K100.

| Words | Signature |
|---|---|
| `n+ n- n* n/` | `( T T -- T )` for one number type T (i32, u32, f32, or a variable); `n/` on u32 is unsigned, on i32 truncates |
| `nmin nmax` | `( T T -- T )` |
| `nneg nabs` | `( T -- T )`; `nabs` of a u32 is itself |
| `n= n< n> n<= n>=` | `( T T -- bool )`; u32 compares unsigned |

```kiln
component Hp i32
: clamp ( x:N lo:N hi:N -- N ) N:num  x lo nmax hi nmin ;
: half ( x:N -- N ) N:num  x 2 N n/ ;                         # 2 N: the literal converted to N
: abs-diff ( a:N b:N -- N ) N:num  a b n- nabs ;
: choose ( a:T b:T c:bool -- T ) T:any  c [ a ] [ b ] if ;
: twice ( x:N q:[ N -- N ] -- N ) N:num  x q call q call ;  # generic and inline
test clamp-f32  { 5.0 0.0 2.0 }  [ clamp ]  =>  { 2.0 } ;
test clamp-i32  { -5 0 10 }      [ clamp ]  =>  { 0 } ;
test clamp-hp   { 50 Hp 0 10 }   [ clamp ]  =>  { 10 } ;
test half-f32   { 3.0 }  [ half ]  =>  { 1.5 } ;
test half-i32   { 7 }    [ half ]  =>  { 3 } ;
test diff-i32   { 3 8 }    [ abs-diff ]  =>  { 5 } ;
test choose-v2  { 1.0 2.0 v2  3.0 4.0 v2  false }  [ choose ]  =>  { 3.0 4.0 v2 } ;
test twice-f32  { 3.0 }  [ [ 2.0 n* ] twice ]  =>  { 12.0 } ;
```

```kiln expect=K125
: clamp ( x:N lo:N hi:N -- N ) N:num  x lo nmax hi nmin ;
: bad ( -- f32 )  1.0 0 2 clamp ;     # N is f32 from x but i32 from lo: write 0.0 2.0
```

**Arrays of any capacity: `T[*]`.** An input `xs:T[*]` takes an array of T of **any capacity** (`i32[8]`, `Item[64]`, a component alias like `Bag`), and a read-only word also takes a data table `T[]`. A call binds T and the capacity; every `[*]` in one signature has that capacity, so an output `T[*]` is the input's array type (`T[*]` of an `i32[8]` is `i32[8]`). `v2[*]` (a concrete element) is generic over the capacity alone. The body uses the array words as usual (`len at set push each-in index-of ...`); `xs clear` gives an empty array of the same type. Two `[*]` inputs of different capacities are K125.

A variable that only a quotation's outputs name, like K in `key:[ T -- K ] ... K:num`, is bound from the caller's quotation (its output type on the bound inputs). std.sort and std.array (`skill/modules-std.md`) are written this way.

```kiln
record Item { id:i32 w:f32 }
: lightest ( xs:T[*] key:[ T -- K ] -- i32 ) T:any K:num            # index of the smallest key, -1 when empty
  -1 0 K xs [ :> e :> i :> best :> bi  e key call :> k  bi 0 i<  k best n<  or  [ i k ] [ bi best ] if ] each-in drop ;
: swap-ends ( xs:T[*] -- T[*] ) T:any
  xs len 1 i- :> n  n 1 i<  [ xs ]  [ xs 0 at :> a  xs n at :> z  xs 0 z set  n a set ]  if ;
test light  { [ 1 2.0 Item  2 0.5 Item  3 1.0 Item ] Item[4] }  [ [ .w ] lightest ]  =>  { 1 } ;
test ints   { [ 5 -2 7 ] i32[8] }  [ [ ] lightest ]  =>  { 1 } ;
test ends   { [ 1 2 3 ] i32[3] }  [ swap-ends ]  =>  { [ 3 2 1 ] i32[3] } ;
test ends-v { [ 1.0 2.0 v2  3.0 4.0 v2 ] v2[6] }  [ swap-ends ]  =>  { [ 3.0 4.0 v2  1.0 2.0 v2 ] v2[6] } ;
```

## Bounded loops: `while max N` examples

The forms are in `SKILL.md` (Bounded loops). Two `while` loops that carry two values each:

```kiln
const MAX-STEPS 200
: halvings ( x:i32 -- i32 )  0 :> k  x k
  [ :> c :> v  v c  v 1 i> ] [ :> c :> v  v 2 i/  c 1 i+ ] while max 32  :> n drop  n ;
: collatz ( x:i32 -- i32 )  x 0
  [ :> s :> v  v s  v 1 i> ]
  [ :> s :> v  v 2 imod 0 i=  [ v 2 i/ ] [ v 3 i* 1 i+ ] if  s 1 i+ ] while max MAX-STEPS  :> steps drop  steps ;
test halve-100 { 100 } [ halvings ]  =>  { 6 } ;
test collatz-6 { 6 }   [ collatz ]   =>  { 8 } ;
```

```kiln expect=K100
: spin ( -- i32 )  0 [ true ] [ 1 i+ ] while ;    # no bound: write while max N
```
