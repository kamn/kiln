// The browser bundle: scripts/embed.ts builds this with Bun.build (IIFE) into every page as window.Kiln.
// A new runtime module (a record kind, audio, assets) is imported here; record kinds add themselves to
// render.kinds when imported (runtime/kinds/*.ts).
import { load, b64, toB64, layoutOf } from "./load";
import { Session, resolve, randomInput } from "./session";
import { Debugger, fromBytes } from "./debugger";
import { hash, columnsHash, lifeHash, bytesHash, hex } from "./hash";
import { makeInput, bindKeys, bindHold, bindPointer, bindStick } from "./input";
import { pick, webgpu, webgl2, kinds, mat, viewProj, boxMesh } from "./render";
import "./kinds/cubes";
import "./kinds/ui";
import "./kinds/lines";
import "./kinds/shapes";
import "./kinds/mesh";
import "./kinds/sprite";
import "./kinds/skinned";
import "./kinds/bodies";
import "./kinds/tiles";
import { pool as fxPool, readFx } from "./kinds/particles";
import { lightsOf } from "./lights";
import { scene, readRecords, gameCamera } from "./records";
import { loadAssets, parseKmesh } from "./assets";
import { createAudio, readAudio } from "./audio";
import { createUiA11y, readUi, createButtonMirror } from "./ui-a11y";
import { Canvas2D } from "./canvas2d";
import { Spatial } from "./spatial";
import { Controls } from "./controls";
import { DeckPads } from "./gamepads";
import * as shell from "./shell";
import { bind } from "./bind";
import { game, defaultKeys } from "./game";
import { snapshot, restore } from "../src/snapshot";
import { physicsState } from "../src/physics";

const Kiln = {
  load, b64, toB64, layoutOf, bind, game, defaultKeys, Session, resolve, randomInput, Debugger, fromBytes,
  snapshot, restore, physicsState, hash, columnsHash, lifeHash, bytesHash, hex,
  makeInput, bindKeys, bindHold, bindPointer, bindStick,
  render: { pick, webgpu, webgl2, kinds, mat, viewProj, boxMesh },
  records: { scene, read: readRecords, gameCamera }, loadAssets, parseKmesh, createAudio, readAudio, createUiA11y, readUi,
  Canvas2D, Spatial, Controls, DeckPads, createButtonMirror,
  shell, particles: { pool: fxPool, read: readFx }, lights: { of: lightsOf },
};
(globalThis as any).Kiln = Kiln;
export type KilnRuntime = typeof Kiln;
