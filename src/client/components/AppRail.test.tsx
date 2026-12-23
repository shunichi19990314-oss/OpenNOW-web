import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { AppRail } from "./AppRail";

/**
 * The rail's brand slot used to be an anonymous accent-gradient blob and the
 * footer carried a decorative palette badge that did nothing. The brand is
 * the OpenNOW logo mark now, and the badge is gone — pin both, plus the
 * removed Friends destination, so they do not creep back.
 */
describe("AppRail", () => {
  const markup = renderToStaticMarkup(
    <AppRail currentPage="home" onNavigate={() => {}} />,
  );

  it("shows the OpenNOW logo mark at the top", () => {
    expect(markup).toContain("app-rail-logo");
    expect(markup).not.toContain("app-rail-mark");
  });

  it("has no Friends destination", () => {
    expect(markup).not.toContain("フレンド");
    expect(markup).not.toContain('aria-label="Friends"');
  });

  it("has no decorative palette badge in the footer", () => {
    expect(markup).not.toContain("app-rail-badge");
    expect(markup).not.toContain("app-rail-divider");
  });
});
