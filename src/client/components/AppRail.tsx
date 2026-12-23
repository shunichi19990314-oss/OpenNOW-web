import { House, Library, Film, Wifi, Settings, Command, Keyboard } from "lucide-react";
import type { JSX } from "react";
import { m } from "motion/react";

import { useTranslation } from "../i18n";
import { OpenNowLogoMark } from "./OpenNowLogoMark";

export type RailPage = "home" | "library" | "captures" | "wifi" | "settings";

interface AppRailProps {
  currentPage: RailPage;
  onNavigate: (page: RailPage) => void;
  /** Opens the command palette (Ctrl/⌘+K). */
  onOpenCommandPalette?: () => void;
  /** Opens the keyboard shortcut sheet (also "?"). */
  onOpenShortcuts?: () => void;
}

/**
 * Vertical icon rail from the desktop build's Paper shell.
 *
 * The desktop client replaced its top navigation with this rail: brand mark at
 * the top, destinations below, utilities pinned to the bottom. Labels stay
 * available as tooltips and accessible names because the icons alone are not
 * self-describing at this size.
 */
export function AppRail({ currentPage, onNavigate, onOpenCommandPalette, onOpenShortcuts }: AppRailProps): JSX.Element {
  const { t } = useTranslation();

  const items: Array<{ id: RailPage; label: string; icon: typeof House }> = [
    { id: "home", label: t("navigation.home"), icon: House },
    { id: "library", label: t("navigation.library"), icon: Library },
    { id: "captures", label: t("navigation.captures"), icon: Film },
    // Sits next to Settings because it is a diagnostic screen, not a place to
    // browse: the visitor arrives here when a stream is already stuttering.
    { id: "wifi", label: t("navigation.wifi"), icon: Wifi },
    { id: "settings", label: t("navigation.settings"), icon: Settings },
  ];

  return (
    <nav className="app-rail" aria-label={t("navigation.railLabel")}>
      <div className="app-rail-brand" aria-hidden="true">
        <OpenNowLogoMark className="app-rail-logo" />
      </div>

      <div className="app-rail-nav">
        {items.map((item) => {
          const Icon = item.icon;
          const active = currentPage === item.id;
          return (
            <m.button
              key={item.id}
              type="button"
              className={`app-rail-button${active ? " app-rail-button--active" : ""}`}
              onClick={() => onNavigate(item.id)}
              title={item.label}
              aria-label={item.label}
              aria-current={active ? "page" : undefined}
              whileTap={{ scale: 0.94 }}
            >
              <Icon size={19} strokeWidth={active ? 2.4 : 2} aria-hidden="true" />
            </m.button>
          );
        })}
      </div>

      <div className="app-rail-footer">
        {onOpenShortcuts && (
          <button
            type="button"
            className="app-rail-button app-rail-button--ghost"
            onClick={onOpenShortcuts}
            title={t("shortcuts.button")}
            aria-label={t("shortcuts.button")}
          >
            <Keyboard size={17} aria-hidden="true" />
          </button>
        )}
        {onOpenCommandPalette && (
          <button
            type="button"
            className="app-rail-button app-rail-button--ghost"
            onClick={onOpenCommandPalette}
            title={t("navigation.commandPalette")}
            aria-label={t("navigation.commandPalette")}
          >
            <Command size={17} aria-hidden="true" />
          </button>
        )}
      </div>
    </nav>
  );
}
