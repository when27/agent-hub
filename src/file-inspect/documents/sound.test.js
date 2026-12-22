import test from "node:test";
import assert from "node:assert/strict";
import { FormatError, bufferReader } from "../reader.js";
import { soundParser } from "./sound.js";

function buildWav() {
  const dataSize = 88200;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0, "latin1");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "latin1");
  buffer.write("fmt ", 12, "latin1");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(44100, 24);
  buffer.writeUInt32LE(176400, 28);
  buffer.writeUInt16LE(4, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "latin1");
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

function buildOgg(payload) {
  const buffer = Buffer.alloc(27 + 1 + payload.length);
  buffer.write("OggS", 0, "latin1");
  buffer[4] = 0;
  buffer[26] = 1;
  buffer[27] = payload.length;
  payload.copy(buffer, 28);
  return buffer;
}

function buildVorbis() {
  const payload = Buffer.alloc(30);
  payload[0] = 1;
  payload.write("vorbis", 1, "latin1");
  payload[11] = 2;
  payload.writeUInt32LE(44100, 12);
  return buildOgg(payload);
}

function buildOpus() {
  const payload = Buffer.alloc(19);
  payload.write("OpusHead", 0, "latin1");
  payload[8] = 1;
  payload[9] = 1;
  payload.writeUInt32LE(48000, 12);
  return buildOgg(payload);
}

function buildFlac() {
  const buffer = Buffer.alloc(4 + 4 + 34);
  buffer.write("fLaC", 0, "latin1");
  buffer[4] = 0x80;
  buffer[5] = 0;
  buffer[6] = 0;
  buffer[7] = 34;
  const value = (44100n << 44n) | (1n << 41n) | (15n << 36n) | 88200n;
  buffer.writeBigUInt64BE(value, 4 + 4 + 10);
  return buffer;
}

function buildMp3() {
  const tag = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);
  const frame = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  return Buffer.concat([tag, frame, Buffer.alloc(100)]);
}

function buildMidi() {
  const buffer = Buffer.alloc(14);
  buffer.write("MThd", 0, "latin1");
  buffer.writeUInt32BE(6, 4);
  buffer.writeUInt16BE(1, 8);
  buffer.writeUInt16BE(3, 10);
  buffer.writeUInt16BE(480, 12);
  return buffer;
}

function factsOf(bytes, name) {
  return new Map(soundParser.inspect(bufferReader(bytes), { name, offset: 0, limit: 10 }).facts);
}

test("reads WAV channels, rate, bits and duration", () => {
  const bytes = buildWav();
  assert.equal(soundParser.matches(bufferReader(bytes), "a.wav"), true);
  const facts = factsOf(bytes, "a.wav");
  assert.equal(facts.get("Channels"), "2");
  assert.equal(facts.get("Sample rate"), "44100 Hz");
  assert.equal(facts.get("Bits"), "16-bit");
  assert.equal(facts.get("Duration"), "0.50 s");
});

test("reads Ogg Vorbis/Opus, FLAC, MP3 and MIDI headers", () => {
  const vorbis = factsOf(buildVorbis(), "a.ogg");
  assert.equal(vorbis.get("Codec"), "Vorbis");
  assert.equal(vorbis.get("Channels"), "2");
  assert.equal(vorbis.get("Sample rate"), "44100 Hz");

  const opus = factsOf(buildOpus(), "a.ogg");
  assert.equal(opus.get("Codec"), "Opus");
  assert.equal(opus.get("Channels"), "1");
  assert.equal(opus.get("Sample rate"), "48000 Hz");

  const flac = factsOf(buildFlac(), "a.flac");
  assert.equal(flac.get("Channels"), "2");
  assert.equal(flac.get("Sample rate"), "44100 Hz");
  assert.equal(flac.get("Bits"), "16-bit");
  assert.equal(flac.get("Duration"), "2.00 s");

  const mp3 = buildMp3();
  assert.equal(soundParser.matches(bufferReader(mp3), "a.mp3"), true);
  const mp3Facts = factsOf(mp3, "a.mp3");
  assert.equal(mp3Facts.get("Bitrate"), "128 kbps");
  assert.equal(mp3Facts.get("Sample rate"), "44100 Hz");
  assert.equal(mp3Facts.get("Channels"), "2");
  assert.equal(mp3Facts.get("Layer"), "III");
  assert.equal(mp3Facts.get("ID3v2"), "2.3");

  const rawMp3 = buildMp3().subarray(10);
  assert.equal(soundParser.matches(bufferReader(rawMp3), "b.mp3"), true);

  const midi = factsOf(buildMidi(), "a.mid");
  assert.equal(midi.get("Format"), "1 (multi-track synchronous)");
  assert.equal(midi.get("Tracks"), "3");
  assert.match(midi.get("Division"), /^480 /);
});

test("refuses damaged sound files", () => {
  assert.equal(soundParser.matches(bufferReader(Buffer.from("plain text")), "a.wav"), false);
  assert.throws(() => soundParser.inspect(bufferReader(Buffer.from("RIFFxxxxWAVE")), { name: "a.wav", offset: 0, limit: 5 }), FormatError);
  assert.throws(() => soundParser.inspect(bufferReader(buildOgg(Buffer.from("other codec payload"))), { name: "a.ogg", offset: 0, limit: 5 }), FormatError);
  assert.throws(() => soundParser.inspect(bufferReader(buildFlac().subarray(0, 20)), { name: "a.flac", offset: 0, limit: 5 }), FormatError);
  assert.throws(() => soundParser.inspect(bufferReader(Buffer.from([0xff, 0x00, 0x00, 0x00])), { name: "a.mp3", offset: 0, limit: 5 }), FormatError);
});