// Regroupe un module du site et ceux qu'il importe en un seul fichier, pour la publication :
// une requête au lieu de cinq ou six sur les pages publiques (le code source ne change pas).
// Aucune dépendance. Ne gère que ce qu'utilise le site : « import { a, b } from "./x.js" »
// et « export const|let|function|async function nom » ; tout autre usage arrête la publication.

import fs from "node:fs";
import path from "node:path";

const IMPORT = /^import\s*\{([^}]*)\}\s*from\s*"\.\/([\w-]+)\.js";[ \t]*$/gm;
const EXPORT = /^export\s+(?:async\s+)?(?:const|let|function)\s+([\w$]+)/gm;

export function bundle(dir, entry) {
  const order = [], seen = new Set(), mods = {};
  const visit = (name, stack) => {
    if (stack.includes(name)) throw new Error("bundle : import circulaire " + stack.concat(name).join(" → "));
    if (seen.has(name)) return;
    seen.add(name);
    const src = fs.readFileSync(path.join(dir, name + ".js"), "utf8");
    const imports = [];
    const body = src.replace(IMPORT, (_, names, from) => {
      imports.push({ from, names: names.split(",").map((s) => s.trim()).filter(Boolean) });
      return "";
    });
    if (/^\s*import\s/m.test(body) || /\bimport\s*\(/.test(body) || /^export\s+(default|\{|\*)/m.test(body)) {
      throw new Error("bundle : " + name + ".js utilise une forme d'import ou d'export non prise en charge");
    }
    imports.forEach((i) => i.names.forEach((n) => { if (/\sas\s/.test(n)) throw new Error("bundle : « as » non pris en charge dans " + name + ".js"); }));
    const exports = [...body.matchAll(EXPORT)].map((m) => m[1]);
    imports.forEach((i) => visit(i.from, stack.concat(name)));
    mods[name] = { imports, exports, code: body.replace(/^export\s+(?=(?:async\s+)?(?:const|let|function)\s)/gm, "") };
    order.push(name);
  };
  visit(entry, []);
  const id = (n) => "__m_" + n.replace(/\W/g, "_");
  // Chaque module garde sa propre portée (des noms comme « esc » existent dans plusieurs fichiers)
  return "// Fichier créé à la publication par tools/bundle.mjs à partir de " + order.map((n) => n + ".js").join(", ") + ". Ne pas modifier.\n" +
    order.map((n) => {
      const m = mods[n];
      const head = m.imports.map((i) => {
        i.names.forEach((x) => { if (!mods[i.from].exports.includes(x)) throw new Error("bundle : " + x + " n'est pas exporté par " + i.from + ".js"); });
        return "const { " + i.names.join(", ") + " } = " + id(i.from) + ";";
      }).join("\n");
      return "const " + id(n) + " = await (async () => {\n" + head + "\n" + m.code + "\nreturn { " + m.exports.join(", ") + " };\n})();\n";
    }).join("\n");
}
