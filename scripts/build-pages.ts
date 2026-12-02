import { writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { permissionEditorScript } from "../pages/ui/permission-editor-script.ts";

export function buildPages() {
  const assets = new URL("../pages/public/assets/", import.meta.url);
  buildSync({
    entryPoints: [fileURLToPath(new URL("../pages/ui/app.ts", import.meta.url))],
    outfile: fileURLToPath(new URL("app.js", assets)),
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
    legalComments: "none",
  });
  writeFileSync(new URL("permission-editor.js", assets), permissionEditorScript);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) buildPages();
