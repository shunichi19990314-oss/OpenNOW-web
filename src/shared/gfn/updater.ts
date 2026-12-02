/** Payload sent to the renderer for the What's New modal */
export interface ReleaseHighlightsPayload {
  /** App version these notes are for (e.g. "0.4.2") */
  version: string;
  /** Display title — defaults to "OpenNOW v{version}" */
  title: string;
  /** Release notes in markdown format */
  bodyMarkdown: string;
  /** Where the body came from */
  source: "github" | "updater-cache" | "fallback";
}
