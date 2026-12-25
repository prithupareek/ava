import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { config } from "./config";
import { HEAR_RATE, PHONE_RATE, VOICES, fromPhone, loadSpeech, modelMismatches, modelsMissing, resample, soundsFinished, speak, speechDir, toPhone, transcribe, voiceNamed } from "./speech";

/**
 * Sets up speech on this computer for phone calls, then checks it:
 *
 *   npm run voice-setup            download the models (once, about 550 MB), then check them
 *   npm run voice-setup -- voices  also play every voice so you can pick one
 *
 * The check speaks a sentence through your speakers, at full quality and then as it will
 * sound over a phone line, and makes sure the sentence is understood when listened back to.
 */

async function download(url: string, to: string) {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status}) for ${url}`);
  const total = Number(res.headers.get("content-length") ?? 0);
  let got = 0;
  let shown = -1;
  const progress = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      got += chunk.length;
      const pct = total ? Math.floor((got / total) * 20) * 5 : -1;
      if (pct !== shown) process.stdout.write(`\r    ${total ? `${(shown = pct)}%` : `${Math.round(got / 1e6)} MB`}   `);
      controller.enqueue(chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body.pipeThrough(progress) as any), fs.createWriteStream(to));
  process.stdout.write("\r    done   \n");
}

async function install() {
  const dir = speechDir();
  fs.mkdirSync(dir, { recursive: true });
  for (const m of modelsMissing()) {
    console.log(`  Downloading ${m.name}, about ${m.mb} MB`);
    const archive = path.join(dir, m.url.endsWith(".tar.bz2") ? path.basename(m.url) : m.file);
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    const part = `${archive}.part`;
    await download(m.url, part);
    fs.renameSync(part, archive);
    if (archive.endsWith(".tar.bz2")) {
      execFileSync("tar", ["xjf", archive, "-C", dir], { stdio: "inherit" });
      fs.rmSync(archive);
    }
    // What was downloaded has to be the files this assistant was written against, byte for byte.
    const bad = modelMismatches(dir, m);
    if (bad.length) {
      for (const file of Object.keys(m.prints)) fs.rmSync(path.join(dir, file), { force: true });
      throw new Error(`The download of ${m.name} does not match its expected fingerprint (${bad.join(", ")}), so it was removed and nothing was installed from it. If the publisher has released a new version, the fingerprints in src/speech.ts need updating; otherwise try again on another network.`);
    }
  }
}

const sherpa = () => createRequire(import.meta.url)("sherpa-onnx-node");

function play(samples: Float32Array, rate: number, name: string) {
  const file = path.join(config.dataDir, `${name}.wav`);
  sherpa().writeWave(file, { samples, sampleRate: rate });
  // macOS has a player built in; elsewhere the file is left for you to open.
  const played = process.platform === "darwin" && spawnSync("afplay", [file]).status === 0;
  if (!played) console.log(`    (saved to ${file}; open it to listen)`);
}

async function main() {
  const wantVoices = process.argv.includes("voices");
  if (modelsMissing().length) {
    console.log("Setting up speech on this computer.");
    await install();
  }
  await loadSpeech();
  fs.mkdirSync(config.dataDir, { recursive: true });
  const name = config.assistantName;
  const line = `Hi, this is ${name}. Your flight to Seattle leaves at seven forty five tomorrow morning, and I moved your dentist appointment to Thursday at three.`;

  console.log(`\nVoice: ${voiceNamed().name}. Speaking at full quality...`);
  let t = Date.now();
  const full = await speak(line);
  const secs = full.samples.length / full.rate;
  console.log(`  made ${secs.toFixed(1)} s of speech in ${((Date.now() - t) / 1000).toFixed(1)} s`);
  play(full.samples, full.rate, "voice-check");

  console.log("The same sentence as it will sound on a phone call...");
  const phone = fromPhone(toPhone(await resample(full.samples, full.rate, PHONE_RATE)));
  play(phone, PHONE_RATE, "voice-check-phone");

  t = Date.now();
  const heard = await transcribe(await resample(phone, PHONE_RATE, HEAR_RATE));
  console.log(`Listening back to the phone version took ${((Date.now() - t) / 1000).toFixed(1)} s. It heard:\n  "${heard}"`);
  const sure = await soundsFinished(await resample(phone, PHONE_RATE, HEAR_RATE));
  console.log(sure === undefined ? "The turn-taking model did not run; calls will go by the wording alone." : `By the sound of it, the speaker had finished: ${Math.round(sure * 100)}% sure.`);
  const ok = /seattle/i.test(heard) && /thursday/i.test(heard);
  console.log(ok ? "\nSpeech works." : "\nThat does not match what was said, so something is wrong with the models. Delete data/speech-models and run this again.");
  if (!ok) process.exitCode = 1;

  if (wantVoices) {
    console.log("\nEvery voice, one after another:");
    for (const v of VOICES) {
      console.log(`  ${v.name}: ${v.about}`);
      const a = await speak(`This is the voice called ${v.name}. How does this one sound?`, { voice: v.name });
      play(a.samples, a.rate, `voice-${v.name}`);
    }
    console.log("\nTo use one, put VOICE_NAME=<name> in .env.");
  } else {
    console.log("To hear the other voices: npm run voice-setup -- voices");
  }
  console.log("Phone calls will now use speech on this computer the next time you run npm start.");
}

main().catch((e) => {
  console.error(`\nSetup failed: ${e.message}`);
  process.exit(1);
});
