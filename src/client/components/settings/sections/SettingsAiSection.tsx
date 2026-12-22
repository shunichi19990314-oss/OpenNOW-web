import { CheckCircle2, KeyRound, ShieldAlert, Sparkles } from "lucide-react";
import { useEffect, useState, type JSX } from "react";

import { useTranslation } from "../../../i18n";
import type { AiPlayerStatus } from "../../../../shared/aiPlayer";

export interface SettingsAiSectionProps {
  showAll: boolean;
}

/**
 * AI player settings.
 *
 * This section explains setup but never asks for the key: a key typed into a
 * web form would end up in the browser, in this repo's issue reports, and in
 * screenshots. The key lives in the server environment, and the UI reports
 * whether the server found it.
 */
export function SettingsAiSection({ showAll }: SettingsAiSectionProps): JSX.Element {
  const { t } = useTranslation();
  const [status, setStatus] = useState<AiPlayerStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const response = await fetch("/api/ai/status", { headers: { Accept: "application/json" } });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json() as AiPlayerStatus;
        if (!cancelled) {
          setStatus(body);
          setError(null);
        }
      } catch (caught) {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : "unavailable");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const configured = status?.configured === true;
  const providerStatuses = status?.providers ?? [];

  return (
    <section className="settings-section">
      {showAll && <div className="settings-section-context">{t("settings.sections.ai")}</div>}
      <div className="settings-section-header">
        <Sparkles size={18} />
        <h2>{t("settings.ai.title")}</h2>
        <p className="settings-hint">{t("settings.ai.description")}</p>
      </div>

      <div className="settings-rows">
        <div className="settings-row">
          <div className="settings-label">
            {t("settings.ai.statusLabel")}
            <span className="settings-hint">
              {loading
                ? t("settings.ai.statusChecking")
                : configured
                  ? t("settings.ai.statusReady")
                  : t("settings.ai.statusMissing")}
            </span>
          </div>
          <div className={`settings-ai-badge${configured ? " settings-ai-badge--ok" : " settings-ai-badge--warn"}`}>
            {configured ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}
            <span>{configured ? t("settings.ai.badgeReady") : t("settings.ai.badgeMissing")}</span>
          </div>
        </div>

        {error && (
          <div className="settings-row">
            <p className="settings-hint settings-hint--warn">{t("settings.ai.statusError")}</p>
          </div>
        )}

        {providerStatuses.length > 0 && (
          <div className="settings-row">
            <div className="settings-label">
              {t("settings.ai.providersLabel")}
              <span className="settings-hint">{t("settings.ai.providersHint")}</span>
            </div>
            <div className="settings-ai-providers">
              {providerStatuses.map((provider) => (
                <div
                  key={provider.provider}
                  className={`settings-ai-provider${provider.configured ? " settings-ai-provider--ok" : " settings-ai-provider--warn"}`}
                >
                  {provider.configured ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}
                  <span className="settings-ai-provider-name">{t(`aiPlayer.providers.${provider.provider}`)}</span>
                  <code className="settings-ai-code">{provider.model}</code>
                </div>
              ))}
            </div>
          </div>
        )}

        {status && (
          <div className="settings-row">
            <div className="settings-label">
              {t("settings.ai.modelLabel")}
              <span className="settings-hint">{t("settings.ai.modelHint")}</span>
            </div>
            <code className="settings-ai-code">{status.model}</code>
          </div>
        )}

        <div className="settings-row settings-row--stacked">
          <div className="settings-label">
            <KeyRound size={14} />
            {t("settings.ai.keyLabel")}
          </div>
          <div className="settings-ai-steps">
            <ol>
              <li>
                {t("settings.ai.step1")}{" "}
                <a href="https://numes.ai/dashboard/keys" target="_blank" rel="noreferrer noopener">
                  numes.ai/dashboard/keys
                </a>
              </li>
              <li>
                {t("settings.ai.step1Openai")}{" "}
                <a href="https://platform.openai.com/api-keys" target="_blank" rel="noreferrer noopener">
                  platform.openai.com/api-keys
                </a>
              </li>
              <li>{t("settings.ai.step2")}</li>
              <li>{t("settings.ai.step3")}</li>
            </ol>
            <pre className="settings-ai-env">
{`NUMES_API_KEY=sk-...
# optional
NUMES_BASE_URL=https://api.numes.ai/api/v1
AI_PLAYER_MODEL=z-ai/glm-5.3
# Any one key is enough; set several to switch in the panel
OPENAI_API_KEY=sk-...
AI_PLAYER_OPENAI_MODEL=gpt-5.4-mini
JARVISAI_API_KEY=sk-...
OPENMINDS_API_KEY=sk-...
VSLLM_API_KEY=sk-...
STEYG_API_KEY=sk-...
GEMINI_API_KEY=...
AI_PLAYER_DAILY_REQUESTS=200`}
            </pre>
            <p className="settings-hint">{t("settings.ai.keyWarning")}</p>
          </div>
        </div>

        <div className="settings-row settings-row--stacked">
          <div className="settings-label">{t("settings.ai.usageLabel")}</div>
          <p className="settings-hint">{t("settings.ai.usageHint")}</p>
        </div>
      </div>
    </section>
  );
}
