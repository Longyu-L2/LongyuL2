// Fetches the Android app into downloads/ at build time, so an upload need not carry it.
//   APK_URL      where the released APK is (its file name is kept)
//   APK_SHA256   its SHA-256: anything else stops the build
// Without APK_URL nothing happens and downloads/ holds whatever the upload brought. An upload may
// also carry APK_URL's own file (same name and SHA-256): then nothing is fetched.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const url = process.env.APK_URL?.trim();
if (url) {
  const expected = (process.env.APK_SHA256 ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error("APK_SHA256 must be the APK's SHA-256 (64 hex characters)");
  const name = new URL(url).pathname.split("/").pop() ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.apk$/.test(name)) throw new Error("APK_URL must end in the APK's file name");
  const carried = readdirSync("downloads").filter((f) => f.endsWith(".apk"));
  if (carried.length) {
    // An upload that carries this very APK (a new release, before it is anywhere to fetch from) needs no fetch.
    const sum = createHash("sha256").update(readFileSync(`downloads/${carried[0]}`)).digest("hex");
    if (carried.length === 1 && carried[0] === name && sum === expected) {
      console.log(`${name} came with the upload, SHA-256 checked`);
      process.exit(0);
    }
    throw new Error("downloads/ already holds an APK other than APK_URL's: upload it or fetch it, not both");
  }
  // Release hosts (GitHub) answer with a redirect to their storage; the SHA-256 below is what is trusted.
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`APK_URL answered ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== expected) throw new Error(`the APK's SHA-256 is ${got}, not APK_SHA256`);
  writeFileSync(`downloads/${name}`, bytes);
  console.log(`fetched ${name}: ${bytes.length} bytes, SHA-256 checked`);
}
