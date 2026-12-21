import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = fileURLToPath(new URL("./", import.meta.url));
const SELECTION = fileURLToPath(
  new URL(
    "../node_modules/@phosphor-icons/web/src/regular/selection.json",
    import.meta.url,
  ),
);
// Where icon class names are written: templates, browser scripts, and the
// services and routes that pass icon names to them.
const SOURCE_DIRECTORIES = ["views", "public/js", "services", "routes"];
const ICON_CLASS = /\bph-[a-z0-9]+(?:-[a-z0-9]+)*/g;

function* sourceFiles(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(file);
    else if (/\.(?:ejs|js)$/.test(entry.name)) yield file;
  }
}

/** Every `ph-*` class the app's source mentions. */
export function iconClassesInSource(root = appRoot) {
  const classes = new Set();
  for (const directory of SOURCE_DIRECTORIES) {
    for (const file of sourceFiles(path.join(root, directory))) {
      for (const [match] of readFileSync(file, "utf8").matchAll(ICON_CLASS)) {
        classes.add(match);
      }
    }
  }
  return classes;
}

// Tenths of a unit on a 1024 grid are invisible; dropping the rest of each
// decimal cuts the stylesheet by a fifth.
// A number that began with "-" or "." was separated by that character
// alone; if rounding drops it ("-0.001" to "0"), a space keeps it apart.
function compactPath(pathData) {
  return pathData.replace(/-?\d*\.\d+/g, (number) => {
    const rounded = String(Number(Number(number).toFixed(1)));
    return /^[-.]/.test(number) && !rounded.startsWith("-")
      ? ` ${rounded}`
      : rounded;
  });
}

function svgDataUrl(pathData) {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1024 1024'><path d='${pathData}'/></svg>`;
  return `url("data:image/svg+xml,${svg.replace(/[<>#%"]/g, encodeURIComponent)}")`;
}

/**
 * The Phosphor icons the app uses, drawn as masks on each icon's ::before
 * where the icon font drew a glyph. The existing `ph ph-name` markup keeps
 * working, icons appear with the page instead of after a 147 KB font
 * download, and only the ~100 icons in use ship instead of 1,512.
 */
export function iconStylesheet(classes = iconClassesInSource()) {
  const { icons } = JSON.parse(readFileSync(SELECTION, "utf8"));
  const pathsByClass = new Map();
  for (const icon of icons) {
    for (const name of icon.properties.name.split(/,\s*/)) {
      pathsByClass.set(`ph-${name}`, compactPath(icon.icon.paths.join(" ")));
    }
  }
  const rules = [...classes]
    .filter((name) => pathsByClass.has(name))
    .sort()
    .map((name) => `.${name}{--ph:${svgDataUrl(pathsByClass.get(name))}}`);
  // Phosphor's glyphs sit 1/16 em below the baseline, as the font did.
  return [
    ".ph{display:inline-flex;align-items:center;justify-content:center;font-style:normal;line-height:1;vertical-align:-0.0625em}",
    '.ph::before{content:"";display:block;flex:none;width:1em;height:1em;background-color:currentColor;-webkit-mask:var(--ph) center/contain no-repeat;mask:var(--ph) center/contain no-repeat}',
    ...rules,
    "",
  ].join("\n");
}
