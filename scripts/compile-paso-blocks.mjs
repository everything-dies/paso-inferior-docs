import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { transformSource } from "./paso-transform.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CONTENT_DIR = path.join(ROOT, "src/content")
const OUT_FILE = path.join(ROOT, "src/generated/paso-compiled.json")

function listMdx(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listMdx(full))
    else if (entry.name.endsWith(".mdx")) out.push(full)
  }
  return out.sort()
}

// Deterministic FNV-1a 64-bit hex hash (zero Node builtins so client Pre.tsx matches identically)
function hashCode(input) {
  const str = input.trim()
  let h1 = 0x811c9dc5
  let h2 = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ (c + i), 0x01000193)
  }
  return ((h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0"))
}

const map = {}
let compiledCount = 0
const errors = []

for (const file of listMdx(CONTENT_DIR)) {
  const rel = path.relative(ROOT, file)
  const lines = fs.readFileSync(file, "utf8").split("\n")
  let open = null

  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(/^([\s>]*)(`{3,})(\w*)/)
    if (!fence) continue
    const [, indent, ticks, lang] = fence
    if (!open) {
      open = { indent: indent.length, ticks, lang, start: i + 1 }
      continue
    }
    if (lang || ticks.length < open.ticks.length) continue

    if (/^(tsx?|jsx?|javascript|typescript)$/i.test(open.lang)) {
      const code = lines
        .slice(open.start, i)
        .map((l) => l.slice(Math.min(open.indent, l.search(/\S|$/))))
        .join("\n")
        .trim()

      if (code.includes("@everything-dies/paso-inferior")) {
        try {
          const { code: compiled } = transformSource(code, {
            filename: `${rel}:${open.start}.tsx`,
          })
          map[hashCode(code)] = compiled.trim()
          compiledCount++
        } catch (err) {
          errors.push(`${rel}:${open.start}: ${err.message}`)
        }
      }
    }
    open = null
  }
}

if (errors.length > 0) {
  console.error("Failed to compile paso-inferior MDX blocks:\n" + errors.join("\n"))
  process.exit(1)
}

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true })
fs.writeFileSync(OUT_FILE, JSON.stringify(map, null, 2) + "\n", "utf8")
console.log(`Compiled ${compiledCount} paso-inferior MDX code blocks -> src/generated/paso-compiled.json`)
