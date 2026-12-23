import { AlertCircle, Check, CheckCircle } from "lucide-react";
import { useRef, useState } from "react";
import { getFanartApiKey, setFanartApiKey } from "../../clients/fanart";
import { getStoredApiKey as loadLastfmApiKey, setApiKey as setLastfmApiKey } from "../../clients/lastfm";
import { getDb } from "../../db";
import { useApiKeyField } from "../../hooks/useApiKeyField";
import { useBoolSetting, useSetting } from "../../hooks/useSetting";
import type { Server } from "../../types/server";
import { CanonIcon } from "../../ui/CanonIcon";
import { SettingRow } from "../settings/components/SettingRow";
import { warnIfLastfmKeyNeedsPro } from "../settings/lib/lastfmProKey";
import { importFailureMessage, importSettingsFile } from "../settings/lib/settingsBackup";
import { saveNewServer } from "./saveNewServer";
import { type AuthMethod, type ConnectionFields, useConnectionTest } from "./useConnectionTest";
import "../settings/components/SettingsView.css";
import "./Wizard.css";
import { errorMessage } from "../../lib/errorMessage";
import { SESSION_STATE_KEYS } from "../../lib/sessionStateKeys";

interface Props {
  onSuccess: (server: Server) => void;
}

type Step = 1 | 2 | 3 | 4;

function hostnameFrom(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

export function Wizard({ onSuccess }: Props) {
  const [step, setStep] = useState<Step>(1);

  // Step 2 fields
  const [url, setUrl] = useState("");
  // Null until the user types one, so the suggestion keeps following the URL.
  const [typedDisplayName, setTypedDisplayName] = useState<string | null>(null);
  const displayName = typedDisplayName ?? hostnameFrom(url);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [authMethod, setAuthMethod] = useState<AuthMethod>("password");
  const connectionTest = useConnectionTest();

  const [altUrl, setAltUrl] = useState("");

  // Step 3 fields (optional setup)
  const lastfmKeyField = useApiKeyField({
    load: loadLastfmApiKey,
    save: setLastfmApiKey,
    onSaved: (key, forget) => void warnIfLastfmKeyNeedsPro(key, forget),
  });
  const fanartKeyField = useApiKeyField({ load: getFanartApiKey, save: setFanartApiKey });
  const [autoCheck, setAutoCheck] = useBoolSetting("updates.auto_check", false);
  const [intervalMin, setIntervalMin] = useSetting("updates.auto_check_interval_min", "60");
  const [, setAutoRefresh] = useBoolSetting("tags.auto_refresh", true);
  const [, setFirstFetchPending] = useBoolSetting(SESSION_STATE_KEYS.firstMetadataFetch, false);
  const [importState, setImportState] = useState<{ status: "idle" | "done" } | { status: "error"; message: string }>({
    status: "idle",
  });
  const importInputRef = useRef<HTMLInputElement>(null);

  async function handleImportSettings(file: File) {
    try {
      await importSettingsFile(file);
      setImportState({ status: "done" });
    } catch (e) {
      setImportState({ status: "error", message: importFailureMessage(e) });
    }
  }

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  function handleUrlChange(v: string) {
    setUrl(v);
    connectionTest.reset();
  }

  function handleCredentialChange(key: "username" | "password" | "apiKey", v: string) {
    if (key === "username") setUsername(v);
    else if (key === "apiKey") setApiKey(v);
    else setPassword(v);
    connectionTest.reset();
  }

  function handleAuthMethodChange(m: AuthMethod) {
    setAuthMethod(m);
    connectionTest.reset();
  }

  const fields: ConnectionFields = { url, username, password, apiKey, authMethod };
  const snapshotMatch = connectionTest.isTested(fields);
  const alternateResult = connectionTest.alternateFor(altUrl);
  const testedCredential = connectionTest.testedCredential;

  const canTest =
    url.trim() !== "" &&
    username.trim() !== "" &&
    (authMethod === "apikey" ? apiKey.trim() !== "" : password.trim() !== "");
  const isConnected = connectionTest.state === "ok" && snapshotMatch;
  let testLabel = "Test connection";
  if (connectionTest.state === "testing") testLabel = "Testing…";
  else if (isConnected) testLabel = "Connected";
  const step2Complete = isConnected && displayName.trim() !== "";

  async function handleFinish(shouldFetchMetadata: boolean) {
    if (!testedCredential) return;
    setSaving(true);
    setSaveError("");
    try {
      // Before the server exists: the app starts its background passes the moment it does.
      await setAutoRefresh(shouldFetchMetadata);
      await setFirstFetchPending(shouldFetchMetadata);
      const db = await getDb();
      onSuccess(await saveNewServer(db, { url, altUrl, displayName, username }, testedCredential));
    } catch (err) {
      setSaveError(errorMessage(err));
      setSaving(false);
    }
  }

  return (
    <div className="wizard-backdrop">
      <div className="wizard">
        <div className="wizard-steps">
          {([1, 2, 3, 4] as Step[]).map((s) => (
            <div key={s} className="wizard-step-dot-wrap">
              <div
                className={`wizard-step-dot${step === s ? " wizard-step-dot--active" : step > s ? " wizard-step-dot--done" : ""}`}
              />
              {s < 4 && <div className={`wizard-step-track${step > s ? " wizard-step-track--done" : ""}`} />}
            </div>
          ))}
        </div>
        <p className="wizard-step-label">Step {step} of 4</p>

        {step === 1 && (
          <div className="wizard-body">
            <div className="wizard-title-row">
              <CanonIcon size={28} className="wizard-mark" />
              <h1 className="wizard-title">Welcome to Canon</h1>
            </div>
            <p className="wizard-desc">
              Canon is a music player for Navidrome that normalizes your tags automatically: genres, descriptors, and
              scenes pulled from Last.fm and your library, organized in the background. Your files are never modified.
            </p>
            <p className="wizard-desc">To get started, connect Canon to your Navidrome server.</p>
            <p className="settings-alpha-notice">
              <strong>Canon is in alpha.</strong> Expect bugs, rough edges, and the occasional crash. Thanks for trying
              it out this early, it means a lot.
            </p>
            <div className="wizard-actions">
              <button className="primary" onClick={() => setStep(2)}>
                Continue
              </button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="wizard-body">
            <h1 className="wizard-title">Connect your Navidrome server</h1>

            <div className="wizard-form">
              <label>
                Server URL
                <input
                  type="url"
                  placeholder="https://music.example.com"
                  value={url}
                  onChange={(e) => handleUrlChange(e.target.value)}
                />
              </label>
              <label>
                Alternate URL <span className="wizard-optional">(optional)</span>
                <input
                  type="url"
                  placeholder="https://music.local:4533"
                  value={altUrl}
                  onChange={(e) => setAltUrl(e.target.value)}
                />
              </label>
              {alternateResult?.state === "testing" && <p className="wizard-feedback">Checking alternate URL…</p>}
              {alternateResult?.state === "ok" && (
                <p className="wizard-feedback wizard-feedback--success">
                  <CheckCircle size={14} />
                  Alternate URL answered.
                </p>
              )}
              {alternateResult?.state === "error" && (
                <p className="wizard-feedback wizard-feedback--error">
                  <AlertCircle size={14} />
                  Alternate URL didn't answer: {alternateResult.error}
                </p>
              )}
              <label>
                Username
                <input
                  type="text"
                  autoComplete="username"
                  value={username}
                  onChange={(e) => handleCredentialChange("username", e.target.value)}
                />
              </label>
              <div className="wizard-auth-method">
                <button
                  type="button"
                  className={`wizard-auth-tab${authMethod === "password" ? " wizard-auth-tab--active" : ""}`}
                  onClick={() => handleAuthMethodChange("password")}
                >
                  Password
                </button>
                <button
                  type="button"
                  className={`wizard-auth-tab${authMethod === "apikey" ? " wizard-auth-tab--active" : ""}`}
                  onClick={() => handleAuthMethodChange("apikey")}
                >
                  API Key
                </button>
              </div>
              {authMethod === "password" ? (
                <label>
                  Password
                  <input
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => handleCredentialChange("password", e.target.value)}
                  />
                </label>
              ) : (
                <label>
                  API Key
                  <input
                    type="text"
                    autoComplete="off"
                    placeholder="Your Navidrome API key"
                    value={apiKey}
                    onChange={(e) => handleCredentialChange("apiKey", e.target.value)}
                  />
                </label>
              )}
              <label>
                Display name
                <input
                  type="text"
                  placeholder="My Music"
                  value={displayName}
                  onChange={(e) => setTypedDisplayName(e.target.value)}
                />
              </label>

              {connectionTest.state === "error" && (
                <p className="wizard-feedback wizard-feedback--error">
                  <AlertCircle size={14} />
                  {connectionTest.error}
                </p>
              )}
              <div className="wizard-actions">
                <button
                  type="button"
                  className={isConnected ? "wizard-test-btn--connected" : undefined}
                  onClick={() => {
                    void connectionTest.run(fields, altUrl);
                  }}
                  disabled={!canTest || connectionTest.state === "testing"}
                >
                  <span className="wizard-test-label" aria-live="polite">
                    {isConnected && <Check size={14} aria-hidden="true" />}
                    {testLabel}
                  </span>
                </button>
                <button type="button" className="primary" onClick={() => setStep(3)} disabled={!step2Complete}>
                  Continue
                </button>
              </div>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="wizard-body">
            <h1 className="wizard-title">Optional setup</h1>
            <p className="wizard-desc">Everything below is optional and can be changed later in Settings.</p>

            <section className="settings-section">
              <h3 className="settings-section-title">Last.fm</h3>
              <SettingRow title="API key" description="Needs a Last.fm Pro subscription." stacked>
                <input type="text" placeholder="Paste your Last.fm API key" {...lastfmKeyField.inputProps} />
              </SettingRow>
            </section>

            <section className="settings-section">
              <h3 className="settings-section-title">Fanart.tv</h3>
              <SettingRow title="API key" stacked>
                <input type="text" placeholder="Paste your Fanart.tv API key" {...fanartKeyField.inputProps} />
              </SettingRow>
            </section>

            <section className="settings-section">
              <h3 className="settings-section-title">Updates</h3>
              <SettingRow title="Check in the background" description="Canon always checks once at startup.">
                <input
                  type="checkbox"
                  checked={autoCheck}
                  onChange={(e) => {
                    void setAutoCheck(e.target.checked);
                  }}
                />
              </SettingRow>
              <SettingRow title="Check interval">
                <select
                  className="settings-select"
                  value={intervalMin}
                  disabled={!autoCheck}
                  onChange={(e) => {
                    void setIntervalMin(e.target.value);
                  }}
                >
                  <option value="10">Every 10 minutes</option>
                  <option value="30">Every 30 minutes</option>
                  <option value="60">Every hour</option>
                  <option value="360">Every 6 hours</option>
                  <option value="1440">Every day</option>
                </select>
              </SettingRow>
            </section>

            <section className="wizard-import-box">
              <h3 className="settings-section-title">Import settings</h3>
              <p className="settings-section-desc">Restore a previously exported settings backup.</p>
              <div className="settings-field settings-field--row">
                <button className="settings-btn" onClick={() => importInputRef.current?.click()}>
                  Import settings
                </button>
                <input
                  ref={importInputRef}
                  type="file"
                  accept="application/json"
                  style={{ display: "none" }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void handleImportSettings(file);
                    e.target.value = "";
                  }}
                />
                {importState.status === "done" && <span className="settings-hint">Imported.</span>}
                {importState.status === "error" && (
                  <span className="settings-hint settings-hint-error">{importState.message}</span>
                )}
              </div>
            </section>

            <div className="wizard-actions">
              <button type="button" onClick={() => setStep(4)}>
                I&rsquo;ll do it later
              </button>
              <button type="button" className="primary" onClick={() => setStep(4)}>
                Continue
              </button>
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="wizard-body">
            <h1 className="wizard-title">Fetch genres and artist info?</h1>
            <p className="wizard-desc">
              Once your library has synced, Canon can look up your albums and artists online in the background, for
              better genres, radio and artist pages.
            </p>
            <p className="wizard-desc">
              A big library can take hours, and album and artist names are sent to services like MusicBrainz and
              Last.fm.
            </p>
            <p className="wizard-desc">You can start it later in Settings, under Metadata.</p>
            {saveError && (
              <p className="wizard-feedback wizard-feedback--error">
                <AlertCircle size={14} />
                {saveError}
              </p>
            )}
            <div className="wizard-actions">
              <button
                type="button"
                onClick={() => {
                  void handleFinish(false);
                }}
                disabled={saving}
              >
                Not now
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  void handleFinish(true);
                }}
                disabled={saving}
              >
                {saving ? "Opening…" : "Start fetching"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
