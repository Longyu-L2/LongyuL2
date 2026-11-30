/**
 * A QR code as one SVG path: the dark modules of the text, a row's neighbours joined into one bar,
 * inside the quiet zone of four modules that scanners expect. Medium error correction. No native
 * imports, so the unit tests run it.
 */
import qrcode from "qrcode-generator";

const QUIET = 4;

/** `size` is the side in modules, quiet zone included; `d` draws the dark ones in that grid. */
export function qrPath(text: string): { size: number; d: string } {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.isDark(r, c)) continue;
      let run = 1;
      while (c + run < n && qr.isDark(r, c + run)) run++;
      d += `M${c + QUIET} ${r + QUIET}h${run}v1h-${run}z`;
      c += run - 1;
    }
  }
  return { size: n + 2 * QUIET, d };
}
