import * as fs from "fs";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { inExtension } from "./engine";

/** Draws an SVG picture as PNG, without a browser. The letters are as wide as those in the tab: Arial, or a free font with equal widths. */

/** Pictures travel through the chat to the model, so they stay small. */
const MAX_BYTES = 1_000_000;

const SYSTEM_FONTS: Partial<Record<NodeJS.Platform, { plain: string[]; signs: string[] }>> = {
  darwin: {
    plain: ["/System/Library/Fonts/Supplemental/Arial.ttf", "/System/Library/Fonts/Supplemental/Arial Bold.ttf"],
    signs: ["/System/Library/Fonts/Supplemental/Arial Unicode.ttf"],
  },
  win32: {
    plain: ["C:\\Windows\\Fonts\\arial.ttf", "C:\\Windows\\Fonts\\arialbd.ttf"],
    signs: ["C:\\Windows\\Fonts\\seguisym.ttf", "C:\\Windows\\Fonts\\msyh.ttc"],
  },
  linux: {
    plain: [],
    signs: ["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"],
  },
};
/** Everything outside of Latin, Greek and Cyrillic letters and common punctuation needs a larger font. */
const OTHER_SIGNS = /[^\u0000-\u052F\u1E00-\u1FFF\u2000-\u206F\u20AC\u2116\u2122\u2190-\u2195]/;

const readFonts = (files: readonly string[]): Uint8Array[] => files.filter((file) => fs.existsSync(file)).map((file) => fs.readFileSync(file));

let ready: Promise<{ fonts: Uint8Array[]; family: string }> | undefined;

async function start() {
  await initWasm(fs.readFileSync(inExtension("dist", "wasm", "resvg.wasm")));
  const arial = readFonts(SYSTEM_FONTS[process.platform]?.plain ?? []);
  return arial.length === 2
    ? { fonts: arial, family: "Arial" }
    : { fonts: readFonts(["Regular", "Bold"].map((weight) => inExtension("media", "fonts", `LiberationSans-${weight}.ttf`))), family: "Liberation Sans" };
}

export async function renderPng(svg: string): Promise<Buffer> {
  ready ??= start();
  const { fonts, family } = await ready.catch((err) => {
    ready = undefined;
    throw err;
  });
  const signs = OTHER_SIGNS.test(svg) ? readFonts(SYSTEM_FONTS[process.platform]?.signs ?? []) : [];
  for (let zoom = 1; ; zoom *= 0.75) {
    const drawing = new Resvg(svg, {
      font: { fontBuffers: [...fonts, ...signs], defaultFontFamily: family, sansSerifFamily: family },
      ...(zoom < 1 ? { fitTo: { mode: "zoom", value: zoom } } : {}),
    });
    const image = drawing.render();
    const png = Buffer.from(image.asPng());
    image.free();
    drawing.free();
    if (png.length <= MAX_BYTES || zoom < 0.3) return png;
  }
}
