// Game-file parsers, most specific signatures first; text configuration files last.
import { quakePakParser } from "./quake-pak.js";
import { doomWadParser } from "./doom-wad.js";
import { valveVpkParser } from "./valve-vpk.js";
import { godotPckParser } from "./godot-pck.js";
import { unrealPakParser } from "./unreal-pak.js";
import { bsaParser, ba2Parser } from "./bethesda-archive.js";
import { unityBundleParser } from "./unity-bundle.js";
import { unrealAssetParser } from "./unreal-asset.js";
import { ddsParser } from "./direct-draw-surface.js";
import { glbParser } from "./gltf-binary.js";
import { iniParser } from "./game-ini.js";

export const gameParsers = [
  unrealAssetParser,
  unityBundleParser,
  ddsParser,
  glbParser,
  quakePakParser,
  doomWadParser,
  valveVpkParser,
  bsaParser,
  ba2Parser,
  godotPckParser,
  unrealPakParser,
  iniParser,
];
