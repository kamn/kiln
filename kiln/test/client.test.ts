import { test, expect } from "bun:test";
import { compile } from "../src/compile";
import { program } from "../src/modules";
import { meta } from "../runtime/meta";
import { linkClient } from "../runtime/client";
import { Session } from "../runtime/session";

function client(src: string) {
  const c = compile(src);
  expect(c.errors).toEqual([]);
  return { bytes: c.bytes!, m: meta(program(src), c) };
}
const example = `
enum Limit { Soft | Hard }
record Sample { here:v2 valid:bool value:u32 }
device Surface {
  sample ( i32 -- Sample Limit )
  paint ( Text Sample Limit -- )
}
extern handler web for Surface
layer Page Surface web ;
: drawSample ( name:Text index:i32 -- u32 ) +Surface
  index Surface.sample :> cap :> result name result cap Surface.paint result.value ;
expose drawSample`;
test("client ports exchange typed values and UTF-8 on separate memory", async () => {
  const { bytes, m } = client(example), calls: any[] = [];
  const { binding } = await linkClient(bytes, m, {
    "Surface.sample": x => [{ here: { x, y: -0.5 }, valid: true, value: 0xffff0000 }, "Soft"],
    "Surface.paint": (...args) => calls.push(args),
  });
  expect(binding.call.drawSample("étoile ☀", 3)).toBe(0xffff0000);
  expect(calls).toEqual([["étoile ☀", { here: { x: 3, y: -0.5 }, valid: true, value: 0xffff0000 }, "Soft"]]);
});
test("missing devices fail to link and no JS imports leak into the replay loader", async () => {
  const { bytes, m } = client(example);
  await expect(linkClient(bytes, m, {})).rejects.toThrow("Surface.sample");
  await expect(Session.open(bytes, m)).rejects.toThrow("K211");
});
