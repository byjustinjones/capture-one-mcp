/**
 * Tool risk classification and the gate that acts on it.
 *
 * This server drives a real photo library, so every tool declares what it can
 * touch and the gate decides whether it is served at all. A tool above the
 * permitted tier is never registered, so it is invisible rather than
 * present-and-failing.
 */
export type RiskLevel =
  /** Pure query. Changes nothing. */
  | "read"
  /** Changes app view state only -- which document/collection is focused.
   *  No image data, metadata or library structure is touched. */
  | "view"
  /** Writes image adjustments, metadata, ratings, or library structure.
   *  Reversible via Capture One's own undo. */
  | "data"
  /** Irreversible: delete, reset adjustments, batch rename, upgrade engine. */
  | "destructive";

export interface ServerConfig {
  allowData: boolean;
  allowDestructive: boolean;
  /** Cap on variants pulled from Capture One in one call. Lowers the schema's
   *  own limit of 500; raising it above 500 has no effect. */
  maxVariants: number;
  /** Cap on variants one EDITING call may touch, whether named in variant_ids
   *  or taken from the current selection. Over the cap is refused before any
   *  write, never truncated. */
  maxTargets: number;
}

export const DEFAULT_MAX_TARGETS = 500;

function envFlag(name: string): boolean {
  const v = process.env[name]?.trim();
  return v === "1" || v?.toLowerCase() === "true";
}

function envInt(name: string, fallback: number, max?: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    console.error(`[capture-one-mcp] ignoring invalid ${name}=${JSON.stringify(raw)}; using ${fallback}`);
    return fallback;
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n <= 0) {
    console.error(`[capture-one-mcp] ignoring non-positive ${name}=${JSON.stringify(raw)}; using ${fallback}`);
    return fallback;
  }
  return max !== undefined ? Math.min(n, max) : n;
}

export function loadConfig(): ServerConfig {
  // Read-only is the default posture: mutation must be opted into explicitly,
  // and irreversible verbs need a second, separate opt-in.
  const allowData = envFlag("CAPTURE_ONE_MCP_ALLOW_WRITE");
  const destructiveRequested = envFlag("CAPTURE_ONE_MCP_ALLOW_DESTRUCTIVE");
  if (destructiveRequested && !allowData) {
    console.error(
      "[capture-one-mcp] CAPTURE_ONE_MCP_ALLOW_DESTRUCTIVE is set without " +
        "CAPTURE_ONE_MCP_ALLOW_WRITE=1; destructive tools remain disabled.",
    );
  }
  return {
    allowData,
    allowDestructive: allowData && destructiveRequested,
    maxVariants: envInt("CAPTURE_ONE_MCP_MAX_VARIANTS", 500, 500),
    maxTargets: envInt("CAPTURE_ONE_MCP_MAX_TARGETS", DEFAULT_MAX_TARGETS),
  };
}

export function isAllowed(risk: RiskLevel, config: ServerConfig): boolean {
  switch (risk) {
    case "read":
    case "view":
      return true;
    case "data":
      return config.allowData;
    case "destructive":
      return config.allowDestructive;
  }
}
