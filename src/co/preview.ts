import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { CaptureOneError, runJxa } from "../jxa/bridge.js";
import { drainTracker } from "./queue-drain.js";

export interface PreviewOptions {
  documentId: string; variantId: string; maxEdge?: number; waitSeconds?: number;
  /** Absolute path ending .jpg in an existing folder; the verified JPEG is also saved there. */
  outputPath?: string;
  /** Replace an existing regular file at outputPath. Off by default. */
  overwrite?: boolean;
  /** Set false when saving to disk only so base64 encoding is skipped. Default true. */
  returnImage?: boolean;
}
export interface PreviewResult {
  documentId: string; variantId: string; batchId: string; width: number; height: number;
  maxEdge: number; bytes: number; mimeType: "image/jpeg"; data: string;
  colorProfile: string; cleanupWarning?: string;
  /** Where the JPEG was saved, when outputPath was given. */
  savedTo?: string;
}
const MAX_BYTES = 8 * 1024 * 1024;

/** Reads the JPEG frame dimensions without decoding or trusting the extension. */
export function jpegDimensions(data: Buffer): { width: number; height: number } {
  if (data.length < 4 || data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9)
    throw new Error("Preview is not a complete JPEG.");
  let offset = 2;
  while (offset + 3 < data.length) {
    if (data[offset++] !== 0xff) throw new Error("Invalid JPEG marker.");
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker !== undefined && marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > data.length) break;
    const size = data.readUInt16BE(offset);
    if (size < 2 || offset + size > data.length) break;
    if (marker !== undefined && [0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf].includes(marker)) {
      if (size < 8) break;
      const height = data.readUInt16BE(offset + 3), width = data.readUInt16BE(offset + 5);
      if (!width || !height) break;
      return { width, height };
    }
    offset += size;
  }
  throw new Error("Cannot read preview JPEG dimensions.");
}

/** Export one explicitly identified variant through a private recipe. Requires write access. */
export async function renderPreview(options: PreviewOptions): Promise<PreviewResult> {
  const { documentId, variantId, maxEdge = 1600, waitSeconds = 60, returnImage = true } = options;
  if (!documentId?.trim() || !variantId?.trim()) throw new Error("Explicit documentId and variantId are required.");
  if (!Number.isInteger(maxEdge) || maxEdge < 64 || maxEdge > 2560) throw new Error("maxEdge must be an integer from 64 to 2560.");
  if (!Number.isInteger(waitSeconds) || waitSeconds < 1 || waitSeconds > 120) throw new Error("waitSeconds must be an integer from 1 to 120.");
  const normDir = (p: string) => {
    const s = p.normalize("NFC");
    return (s.length > 1 ? s.replace(/\/+$/, "") : s).toLowerCase();
  };
  const isInsideDir = (candidate: string, dir: string) => {
    if (!dir) return false;
    const cp = normDir(candidate), dp = normDir(dir);
    return cp === dp || cp.startsWith(dp + "/");
  };
  // output_path is checked before anything is created or submitted, so a bad
  // path costs nothing. The write itself re-checks (O_EXCL / O_NOFOLLOW)
  // because the filesystem can change during the render.
  const { outputPath, overwrite = false } = options;
  let outputReal: string | null = null;
  if (outputPath !== undefined) {
    if (typeof outputPath !== "string" || outputPath.includes("\0") || !outputPath.startsWith("/") || !/\.jpg$/i.test(outputPath))
      throw new Error("output_path must be an absolute path ending in .jpg.");
    // Refused outright rather than normalised: a path that climbs out of
    // where it appears to point is not one to write a file to.
    if (/(?:^|\/)\.\.(?:\/|$)/.test(outputPath)) throw new Error("output_path must not contain '..'.");
    const parent = await realpath(dirname(outputPath)).catch(() => null);
    if (!parent || !(await stat(parent)).isDirectory())
      throw new Error(`output_path's folder '${dirname(outputPath)}' does not exist; create it first.`);
    outputReal = join(parent, basename(outputPath));
    const existing = await lstat(outputReal).catch(() => null);
    if (existing && (!overwrite || !existing.isFile()))
      throw new Error(existing.isFile()
        ? `'${outputPath}' already exists; pass overwrite: true to replace it.`
        : `'${outputPath}' exists and is not a regular file; refusing to replace it.`);
  }
  if (outputReal) {
    // Checked here, before the temp folder and the private recipe exist, so a
    // refusal leaves nothing behind. The start script repeats the check in
    // case the document changes in between.
    const capturesRaw = await runJxa<string | null>(`
      const d = requireDoc();
      function normDoc(s) { s = String(s).normalize("NFC"); while (s.length > 1 && s.slice(-1) === "/") s = s.slice(0, -1); return s; }
      if (normDoc(d.id()) !== normDoc(args.documentId)) throw new Error("CO_MCP_WRONG_DOCUMENT: preview document does not match the front document.");
      let c = null;
      try { c = d.captures(); } catch (e) {}
      return c ? String(c) : null;
    `, {args: {documentId}, timeoutMs: 10_000});
    let captures = capturesRaw && capturesRaw !== "missing value" ? capturesRaw : "";
    while (captures.length > 1 && captures.endsWith("/")) captures = captures.slice(0, -1);
    const capturesReal = captures ? await realpath(captures).catch(() => captures) : "";
    for (const p of [outputPath!, outputReal]) {
      for (const c of new Set([captures, capturesReal])) {
        if (isInsideDir(p, c))
          throw new Error(`output_path is inside this session's Capture folder ('${captures}'); choose another folder. Nothing was rendered.`);
      }
    }
  }
  const folder = await realpath(await mkdtemp(join(tmpdir(), "capture-one-mcp-preview-")));
  const recipeName = "MCP Preview " + randomUUID();
  const args = { documentId, variantId, maxEdge, folder, recipeName,
    outputPaths: outputPath !== undefined ? [outputPath, outputReal] : [] };
  let drained = false;
  // Stronger than drained: the job was seen and left the queue, or its output
  // exists. A quiet-period drain alone cannot rule out a job that simply has
  // not appeared yet, and deleting the recipe under such a job is the mistake
  // cleanup must never make.
  let completed = false;
  let preSubmitRefusal = false;
  let batchId = "";
  let result: PreviewResult | undefined;
  let failure: unknown;
  try {
    const started = await runJxa<{batchId: string}>(`
      function normDoc(s) {
        s = String(s).normalize("NFC");
        while (s.length > 1 && s.slice(-1) === "/") s = s.slice(0, -1);
        return s;
      }
      function normDirLower(s) { return normDoc(s).toLowerCase(); }
      const resolved = resolveTargets({variantIds: [args.variantId]});
      const d = resolved.doc;
      if (normDoc(d.id()) !== normDoc(args.documentId)) throw new Error("CO_MCP_WRONG_DOCUMENT: preview document does not match the front document.");
      if (resolved.targets.length !== 1 || resolved.notFound.length) throw new Error("CO_MCP_REFUSED: Preview variant was not found; no processing submitted.");
      // Never save a preview among the originals: a stray JPEG in the Capture
      // folder is imported into the session as if it were a capture, and on a
      // catalog (which has no Capture folder) saving into the source image's
      // folder could overwrite a camera JPEG original.
      if (args.outputPaths.length) {
        let captures = null;
        try { captures = d.captures(); } catch (e) {}
        captures = captures ? String(captures) : "";
        if (captures && captures !== "missing value") {
          const capNorm = normDirLower(captures);
          for (let i = 0; i < args.outputPaths.length; i++) {
            const p = normDirLower(args.outputPaths[i]);
            if (p === capNorm || p.indexOf(capNorm + "/") === 0)
              throw new Error("CO_MCP_REFUSED: output_path is inside this session's Capture folder ('" + captures + "'); choose another folder. Nothing was rendered.");
          }
        }
        let imgPath = null;
        try { imgPath = String(resolved.targets[0].parentImage().path()); } catch (e) {}
        if (imgPath && imgPath !== "missing value" && imgPath.indexOf("/") !== -1) {
          const imgDir = normDirLower(imgPath.slice(0, imgPath.lastIndexOf("/")) || "/");
          for (let i = 0; i < args.outputPaths.length; i++) {
            const p = normDirLower(args.outputPaths[i]);
            if (p === imgDir || p.indexOf(imgDir + "/") === 0)
              throw new Error("CO_MCP_REFUSED: output_path is inside the source image's folder; choose another folder. Nothing was rendered.");
          }
        }
      }
      const current = d.currentRecipe();
      const currentName = current ? String(current.name()) : null;
      // Snapshot other recipes' enabled flags before creating the private
      // recipe: Capture One 16.8.6+ can uncheck previously enabled recipes
      // when a new recipe is created, which would silently alter UI exports.
      const enabledBefore = [];
      try {
        const existingRecipes = d.recipes();
        for (let i = 0; i < existingRecipes.length; i++) {
          try { enabledBefore.push([existingRecipes[i], Boolean(existingRecipes[i].enabled())]); } catch (e) {}
        }
      } catch (e) {}
      let r;
      try {
        r = co.make({new: "recipe", at: d, withProperties: {name: args.recipeName, enabled: false}});
      } catch (e) {
        throw new Error("CO_MCP_REFUSED: Could not create preview recipe (" + String(e) + "); no processing submitted.");
      }
      // Everything up to co.process is provably PRE-submission: if it fails,
      // nothing was queued, so the private recipe must be removed here. Leaving
      // it to the caller's cleanup -- which only runs once the queue has drained
      // -- leaked one "MCP Preview <uuid>" recipe into the user's document on
      // every failed configuration, permanently.
      try {
        // Some versions select newly created recipes or uncheck existing ones.
        // Restore both immediately, before processing.
        if (currentName && String(d.currentRecipe().name()).normalize("NFC") !== currentName.normalize("NFC")) d.currentRecipe = current;
        for (let i = 0; i < enabledBefore.length; i++) {
          try {
            if (Boolean(enabledBefore[i][0].enabled()) !== enabledBefore[i][1]) enabledBefore[i][0].enabled = enabledBefore[i][1];
          } catch (e) {}
        }
        const settings = {enabled:false, outputFormat:"JPEG", jpegQuality:85,
          colorProfile:"sRGB Color Space Profile", scalingMethod:"Long_Edge", scalingUnit:"pixels",
          primaryScalingValue:args.maxEdge, upscale:false, rootFolderType:"custom location",
          outputSubFolder:"", outputNameFormat:"preview", existingFiles:"skip",
          exportCropMethod:"respect", sharpening:"no output sharpening"};
        Object.keys(settings).forEach(function(key) { if (key !== "rootFolderType") r[key] = settings[key]; });
        r.rootFolderLocation = Path(args.folder);
        r.rootFolderType = settings.rootFolderType;
        Object.keys(settings).forEach(function(key) {
          if (r[key]() !== settings[key]) throw new Error("CO_MCP_REFUSED: Preview recipe read-back failed for " + key + "; no processing submitted.");
        });
        let destination = normDoc(r.rootFolderLocation());
        if (destination !== normDoc(args.folder)) throw new Error("CO_MCP_REFUSED: Preview destination read-back mismatch; no processing submitted.");
      } catch (e) {
        try { co.delete(r); } catch (e2) {}
        throw e;
      }
      // From here submission is uncertain, so the recipe is never removed on a
      // failure path -- deleting a recipe with work possibly queued against it
      // is the worse mistake.
      const batch = co.process(resolved.targets, {recipe: args.recipeName});
      if (typeof batch !== "string" || !batch.trim() || /^ERROR/i.test(batch.trim()))
        throw new Error("Preview processing not confirmed: " + String(batch) + ". Inspect queue before retrying.");
      return {batchId: batch.trim()};
    `, {args, mutating: true, timeoutMs: 60_000});
    batchId = started.batchId;
    const deadline = Date.now() + waitSeconds * 1000;
    const drain = drainTracker();
    const renderedPath = join(folder, "preview.jpg");
    do {
      const pending = await runJxa<number>(`
        const d = requireDoc();
        function normDoc(s) { s = String(s).normalize("NFC"); while (s.length > 1 && s.slice(-1) === "/") s = s.slice(0, -1); return s; }
        if (normDoc(d.id()) !== normDoc(args.documentId)) throw new Error("CO_MCP_WRONG_DOCUMENT: preview document changed while waiting.");
        return d.jobs().length;
      // Floor the Apple Event budget. Deriving it from the REMAINING wait meant
      // the final poll often started with tens of milliseconds left, so osascript
      // was killed and the call reported "did not respond within 0s" instead of
      // the honest "queue did not drain before the deadline" below. The loop
      // condition, not this timeout, is what bounds the total wait.
      `, {args, mutationInFlight: true, timeoutMs: Math.min(10_000, Math.max(5_000, deadline - Date.now()))});
      // The rendered file existing is completion evidence even if the job was
      // never caught in the queue. Checked only once the queue reads empty, so
      // a file still being written by a pending job is not mistaken for done.
      const fileSeen = pending === 0 && await lstat(renderedPath).then(st => st.isFile(), () => false);
      if (fileSeen) completed = true;
      const drainedBy = drain.observe(pending, fileSeen);
      if (drainedBy) {
        drained = true;
        if (drainedBy === "queue-observed") completed = true;
        break;
      }
      if (Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, Math.min(500, deadline - Date.now())));
    } while (Date.now() < deadline);
    if (!drained) throw new Error("Preview queue did not drain before the deadline; do not retry blindly.");
    if (!completed) throw new Error("The queue stayed empty but no preview job was observed and no preview file appeared; the job may still be pending. Do not retry blindly.");
    const file = await open(join(folder, "preview.jpg"), constants.O_RDONLY | constants.O_NOFOLLOW);
    let data: Buffer;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 4 || stat.size > MAX_BYTES) throw new Error("Preview file is missing, invalid, or exceeds 8 MiB.");
      // Bounded read even if another process changes the size after stat.
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const chunk = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (!chunk.bytesRead) break;
        bytesRead += chunk.bytesRead;
      }
      if (bytesRead > MAX_BYTES) throw new Error("Preview exceeds 8 MiB.");
      data = buffer.subarray(0, bytesRead);
    } finally { await file.close(); }
    const dimensions = jpegDimensions(data);
    if (Math.max(dimensions.width, dimensions.height) > maxEdge) throw new Error("Preview exceeds the requested pixel bound.");
    if (outputReal) {
      if (overwrite) {
        // Atomic replacement: verify destination is still absent or a regular
        // file (never a symlink/directory), write a sibling temp file with
        // O_EXCL | O_NOFOLLOW, then rename so a write failure never corrupts
        // the existing file.
        const cur = await lstat(outputReal).catch(() => null);
        if (cur && !cur.isFile()) {
          throw new Error(`Rendered, but '${outputPath}' is no longer a regular file; refusing to replace it.`);
        }
        const staged = join(dirname(outputReal), `.${basename(outputReal)}.tmp-${randomUUID()}`);
        try {
          const out = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
          try { await out.writeFile(data); } finally { await out.close(); }
          await rename(staged, outputReal);
        } catch (error) {
          await unlink(staged).catch(() => {});
          throw new Error(`Rendered, but could not save to '${outputPath}': ${String(error)}`);
        }
      } else {
        // O_EXCL makes "never replace without overwrite" hold even if a file
        // appeared during the render; O_NOFOLLOW stops a symlink planted there
        // redirecting the write.
        const out = await open(outputReal, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644)
          .catch(error => { throw new Error(`Rendered, but could not save to '${outputPath}': ${String(error)}`); });
        try { await out.writeFile(data); } finally { await out.close(); }
      }
    }
    result = {documentId, variantId, batchId, ...dimensions, maxEdge, bytes:data.length,
      mimeType:"image/jpeg", data: returnImage ? data.toString("base64") : "", colorProfile:"sRGB Color Space Profile",
      ...(outputPath !== undefined ? {savedTo: outputPath} : {})};
  } catch (error) {
    failure = error;
    const msg = error instanceof Error ? error.message : String(error);
    if (
      !batchId &&
      ((error instanceof CaptureOneError && (error.code === "WRONG_DOCUMENT" || error.code === "NO_DOCUMENT")) ||
        /CO_MCP_REFUSED|CO_MCP_WRONG_DOCUMENT|no processing submitted|Capture folder|source image's folder/i.test(msg))
    ) {
      preSubmitRefusal = true;
    }
  }
  // Never delete a recipe/folder after uncertain submission or while jobs may remain.
  let cleanupWarning: string | undefined;
  if (preSubmitRefusal) {
    // Nothing was submitted to co.process and any created recipe was already
    // deleted inside the script; remove the empty temp folder so it does not leak.
    await rm(folder, {recursive:true, force:true}).catch(() => {});
  } else if (drained && completed) {
    try {
      await runJxa(`
        const d = requireDoc();
        function normDoc(s) { s = String(s).normalize("NFC"); while (s.length > 1 && s.slice(-1) === "/") s = s.slice(0, -1); return s; }
        if (normDoc(d.id()) !== normDoc(args.documentId)) throw new Error("CO_MCP_WRONG_DOCUMENT: preview document changed before cleanup.");
        if (d.jobs().length) throw new Error("Queue became active; retaining preview recipe.");
        const rs = d.recipes();
        for (let i=0; i<rs.length; i++) if (String(rs[i].name()).normalize("NFC") === String(args.recipeName).normalize("NFC")) co.delete(rs[i]);
        return true;
      `, {args, mutating:true, timeoutMs:10_000});
      await rm(folder, {recursive:true, force:true});
    } catch (error) { cleanupWarning = `Retained recipe '${recipeName}' and folder '${folder}': ${String(error)}`; }
  } else if (drained) {
    cleanupWarning =
      `Retained recipe '${recipeName}' and folder '${folder}': the queue stayed empty but no job ` +
      "was ever observed and no preview file appeared, so the job may still be pending. Inspect " +
      "the processing queue before removing either.";
  } else {
    cleanupWarning =
      `Temp folder '${folder}' retained. If processing was submitted, recipe '${recipeName}' is ` +
      "also retained deliberately — inspect the processing queue before removing either or retrying. " +
      "(A failure during recipe setup removes the recipe itself, since nothing was submitted.)";
  }
  if (failure) {
    // Preserve the bridge's error code. Rewrapping in a plain Error made every
    // preview failure surface as UNEXPECTED, so a client lost the one code it
    // would branch on -- WRONG_DOCUMENT -- to stop and re-bind.
    const detail = `${cleanupWarning ?? "Preview resources cleaned up."}`;
    if (failure instanceof CaptureOneError) {
      throw new CaptureOneError(`${failure.message} ${detail}`, failure.code, failure.detail ?? detail);
    }
    throw new Error(`${String(failure)} ${detail}`);
  }
  if (!result) throw new Error("No preview result.");
  return {...result, ...(cleanupWarning ? {cleanupWarning} : {})};
}
