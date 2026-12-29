// The browser bundle: scripts/embed.ts builds this with Bun.build (IIFE) into every page as window.Kiln.
// A new runtime module (a record kind, audio, assets) is imported here; record kinds add themselves to
// render.kinds when imported (runtime/kinds/*.ts).
import { load, b64, toB64, layoutOf } from "./load";
import { Session, resolve, randomInput } from "./session";
import { Debugger, fromBytes } from "./debugger";
import { hash, columnsHash, lifeHash, bytesHash, hex } from "./hash";
import { makeInput, bindKeys, bindHold, bindPointer, bindStick } from "./input";
import { BrowserInput } from "./browser";
import { FrameTimes } from "./timing";
import { linkClient } from "./client";
import { web } from "./web";
import { domPorts } from "./dom";
import { Stage, Node, Vec, View, Paint } from "./stage";
import { Surfaces, Target, stream } from "./surfaces";
import { pick, webgpu, webgl2, glContext, projection, kinds, mat, viewProj, boxMesh } from "./render";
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
import { createStorage, saveSlots } from "./storage";
import { scorePorts } from "./score";
import { createAudio, readAudio } from "./audio";
import { createUiA11y, readUi, createButtonMirror } from "./ui-a11y";
import { Canvas2D, pathPorts, imageSurface } from "./canvas2d";
import { Spatial } from "./spatial";
import { Controls } from "./controls";
import { DeckPads } from "./gamepads";
import * as shell from "./shell";
import { bind } from "./bind";
import { game, defaultKeys } from "./game";
import { snapshot, restore } from "../src/snapshot";
import { physicsState } from "../src/physics";

const Kiln = {
  load, b64, toB64, layoutOf, bind, game, linkClient, web, defaultKeys, Session, resolve, randomInput, Debugger, fromBytes,
  createStorage, saveSlots, snapshot, restore, physicsState, hash, columnsHash, lifeHash, bytesHash, hex,
  makeInput, bindKeys, bindHold, bindPointer, bindStick,
  render: { pick, webgpu, webgl2, glContext, projection, Stage, Node, Vec, View, Paint, Surfaces, Target, stream, kinds, mat, viewProj, boxMesh },
  records: { scene, read: readRecords, gameCamera }, loadAssets, parseKmesh, createAudio, readAudio, scorePorts, createUiA11y, readUi,
  FrameTimes, Canvas2D, pathPorts, imageSurface, Spatial, BrowserInput, domPorts, Controls, DeckPads, createButtonMirror,
  shell, particles: { pool: fxPool, read: readFx }, lights: { of: lightsOf },
};
(globalThis as any).Kiln = Kiln;
export type KilnRuntime = typeof Kiln;
