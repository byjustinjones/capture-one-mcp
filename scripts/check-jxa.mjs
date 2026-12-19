#!/usr/bin/env node
/**
 * Every Capture One call embeds JXA source inside a TypeScript template
 * literal. Two failure modes are invisible to `tsc` alone:
 *   - a stray backtick in an embedded comment silently ends the literal
 *     (this actually happened, and tsc's error points nowhere near the cause);
 *   - the embedded JXA can be syntactically invalid JS and only fail at runtime.
 *
 * This parses each embedded body with `new Function` so both are caught in CI.
 *
 * It also rejects control characters in the cooked script text. argv cannot
 * carry a NUL byte, so a script containing one fails inside execFile with
 * ERR_INVALID_ARG_VALUE -- before osascript runs and without mentioning Capture
 * One at all. The transport now uses stdin, which removes that failure, but a
 * control character in script source is still almost always an escaping slip.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function walk(dir, exts) {
  return readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    return statSync(p).isDirectory()
      ? walk(p, exts)
      : exts.some((ext) => p.endsWith(ext)) ? [p] : [];
  });
}

const files = [
  ...walk("src", [".ts"]),
  ...walk("scripts", [".mjs"]).filter((p) => p !== join("scripts", "check-jxa.mjs")),
];

let checked = 0;
let failed = 0;

for (const file of files) {
  const src = readFileSync(file, "utf8");
  // Bodies passed to runJxa: the backtick-delimited argument. The generic may
  // itself contain '>' (e.g. runJxa<Omit<X, "y">>), so it cannot be matched with
  // a [^>]* class -- doing so silently skipped a whole file.
  const re = /runJxa\s*(?:<[\s\S]*?>)?\s*\(\s*`([\s\S]*?)`\s*[,)]/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    checked++;
    // Line of the body's opening backtick, for error messages.
    const line = src.slice(0, m.index + m[0].indexOf("`") + 1).split("\n").length;

    // The captured text is the RAW source; cook it the way TS would, since the
    // cooked text is what osascript actually receives.
    let cooked;
    try {
      cooked = new Function(`return \`${m[1].replace(/`/g, "\\`")}\`;`)();
    } catch {
      cooked = m[1];
    }

    // Parse the COOKED text. Parsing the raw text passed a body whose
    // `/^Error:\s*/` cooks to `/^Error:s*/` -- a regex that silently stopped
    // stripping "Error: " -- and one whose `\/` cooked into a `//` comment
    // that swallowed the rest of the line.
    try {
      new Function("co", "args", "requireDoc", "app", "delay", "Path", cooked);
    } catch (err) {
      failed++;
      console.error(`FAIL ${file}:${line}: embedded JXA does not parse -- ${err.message}`);
    }

    // A lone backslash in the raw template is almost always one of those
    // slips: \s, \d, \. and \/ all cook to the bare character. Regex and
    // string escapes meant for the JXA side must be written doubled (\\s).
    const lone = /(?<!\\)(?:\\\\)*\\([^\\`$])/.exec(m[1]);
    if (lone) {
      failed++;
      const at = line + m[1].slice(0, lone.index).split("\n").length - 1;
      console.error(
        `FAIL ${file}:${at}: lone backslash before '${lone[1]}' in embedded JXA cooks to ` +
          `'${lone[1]}' -- write it doubled so the script sees the escape.`,
      );
    }
    const control = [...cooked].find((ch) => {
      const c = ch.charCodeAt(0);
      return c < 32 && ch !== "\n" && ch !== "\r" && ch !== "\t";
    });
    if (control !== undefined) {
      failed++;
      console.error(
        `FAIL ${file}: embedded JXA contains a control character ` +
          `(charCode ${control.charCodeAt(0)}). Write it as an escape sequence the script ` +
          `interprets at its own runtime, or avoid needing one.`,
      );
    }
  }
}

console.log(`${checked} embedded JXA blocks checked, ${failed} failed`);
// A file that calls runJxa but contributed no checked block means the matcher
// missed it -- fail loudly rather than reporting a clean run over nothing.
for (const file of files) {
  const src = readFileSync(file, "utf8");
  // Ignore the declaration in the bridge itself -- only call sites carry a body.
  const body = src.replace(/export\s+async\s+function\s+runJxa[\s\S]*?\{/, "");
  const calls = (body.match(/runJxa\s*[<(]/g) ?? []).length;
  const matched = (body.match(/runJxa\s*(?:<[\s\S]*?>)?\s*\(\s*`/g) ?? []).length;
  if (calls > matched) {
    console.error(`FAIL ${file}: ${calls} runJxa call(s) but only ${matched} matched the extractor`);
    failed++;
  }
}
process.exit(failed ? 1 : 0);
