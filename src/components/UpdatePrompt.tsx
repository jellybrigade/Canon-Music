import { getVersion } from "@tauri-apps/api/app";
import type { Update } from "@tauri-apps/plugin-updater";
import { Download } from "lucide-react";
import { useEffect, useState } from "react";
import { type DownloadProgress, installAndRestart } from "../lib/updater";
import { useModalChrome } from "../ui/useModalChrome";
import "./UpdatePrompt.css";
import { boundedFetch } from "../clients/boundedFetch";
import { errorMessage } from "../lib/errorMessage";
import { plural } from "../lib/plural";
import { semverCompare } from "../lib/semver";

interface ChangelogSection {
  heading: string;
  items: string[];
}

interface VersionChangelog {
  version: string;
  sections: ChangelogSection[] | null;
  raw: string;
}

function parseChangelog(body: string): ChangelogSection[] | null {
  const lines = body.trim().split("\n");
  const sections: ChangelogSection[] = [];
  let current: ChangelogSection | null = null;

  for (const line of lines) {
    const heading = line.match(/^#{1,3}\s+(.+)/);
    if (heading) {
      const name = (heading[1] ?? "").trim();
      if (/^canon\s+v\d/i.test(name)) continue;
      current = { heading: name, items: [] };
      sections.push(current);
    } else if (current && line.match(/^[-*]\s+/)) {
      current.items.push(line.replace(/^[-*]\s+/, "").trim());
    }
  }

  return sections.length > 0 ? sections : null;
}

interface Release {
  tag_name: string;
  body: string;
}

// The feed is a third-party response: a release without a string tag is dropped, a missing body reads as empty.
function releaseFrom(value: unknown): Release | null {
  if (typeof value !== "object" || value === null) return null;
  if (!("tag_name" in value) || typeof value.tag_name !== "string") return null;
  const body = "body" in value && typeof value.body === "string" ? value.body : "";
  return { tag_name: value.tag_name, body };
}

function releasesFrom(json: unknown): Release[] {
  if (!Array.isArray(json)) return [];
  return json.map(releaseFrom).filter((release) => release !== null);
}

const SECTION_COLORS: Record<string, string> = {
  added: "changelog-badge--added",
  fixed: "changelog-badge--fixed",
  changed: "changelog-badge--changed",
  removed: "changelog-badge--removed",
};

interface Props {
  update: Update;
  onDismiss: () => void;
}

export function UpdatePrompt({ update, onDismiss }: Props) {
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [changelogs, setChangelogs] = useState<VersionChangelog[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const currentVersion = await getVersion();
        const resp = await boundedFetch("https://api.github.com/repos/jellybrigade/Canon-Music/releases?per_page=50");
        if (!resp.ok) throw new Error("fetch failed");
        const releases = releasesFrom(await resp.json());
        if (cancelled) return;

        const filtered = releases
          .filter((r) => {
            const ver = r.tag_name.replace(/^v/, "");
            return semverCompare(ver, currentVersion) > 0 && semverCompare(ver, update.version) <= 0;
          })
          .sort((a, b) => semverCompare(b.tag_name, a.tag_name));

        if (filtered.length > 0) {
          setChangelogs(
            filtered.map((r) => ({
              version: r.tag_name.replace(/^v/, ""),
              sections: parseChangelog(r.body),
              raw: r.body,
            })),
          );
          return;
        }
      } catch {
        // fall through to default
      }

      if (!cancelled && update.body) {
        setChangelogs([
          {
            version: update.version,
            sections: parseChangelog(update.body),
            raw: update.body,
          },
        ]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [update.version, update.body]);

  async function handleInstall() {
    setInstalling(true);
    setError(null);
    try {
      await installAndRestart(update, setProgress);
    } catch (e) {
      setInstalling(false);
      setProgress(null);
      setError(errorMessage(e));
    }
  }

  const pct = progress?.total && progress.total > 0 ? Math.round((progress.downloaded / progress.total) * 100) : null;

  // No backdrop dismissal: the two actions are the point of the prompt. Escape is the
  // keyboard route to Later, so it stands down with the button, mid-install.
  const chrome = useModalChrome(onDismiss, { closable: !installing });

  const multiVersion = changelogs && changelogs.length > 1;

  return (
    <div className="update-prompt-backdrop">
      <div className="update-prompt" {...chrome}>
        <div className="update-prompt-header">
          <Download size={18} className="update-prompt-icon" />
          <span className="update-prompt-title">Canon {update.version} is ready</span>
        </div>

        {changelogs && changelogs.length > 0 && (
          <div className="update-prompt-changelog">
            <p className="update-prompt-changelog-label">
              {multiVersion
                ? `What's new (${changelogs.length} ${plural(changelogs.length, "version")})`
                : "What's new"}
            </p>
            <div className="update-prompt-changelog-sections">
              {changelogs.map((cl) => (
                <div key={cl.version} className="changelog-release">
                  {multiVersion && <p className="changelog-version-label">v{cl.version}</p>}
                  {cl.sections ? (
                    cl.sections.map((section) => {
                      const colorClass = SECTION_COLORS[section.heading.toLowerCase()] ?? "changelog-badge--changed";
                      return (
                        <div key={section.heading} className="changelog-section">
                          <span className={`changelog-badge ${colorClass}`}>{section.heading}</span>
                          {section.items.length > 0 && (
                            <ul className="changelog-items">
                              {section.items.map((item, i) => (
                                <li key={i}>{item}</li>
                              ))}
                            </ul>
                          )}
                        </div>
                      );
                    })
                  ) : (
                    <pre className="update-prompt-changelog-body">{cl.raw.trim()}</pre>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {installing && (
          <div className="update-prompt-progress">
            <div className="update-prompt-progress-track">
              <div
                className="update-prompt-progress-fill"
                style={{ width: pct !== null ? `${pct}%` : "100%" }}
                data-indeterminate={pct === null}
              />
            </div>
            <span className="update-prompt-progress-label">
              {pct !== null ? `Downloading… ${pct}%` : "Downloading…"}
            </span>
          </div>
        )}

        {error && <p className="update-prompt-error">{error}</p>}

        <div className="update-prompt-actions">
          <button className="update-prompt-btn" onClick={onDismiss} disabled={installing}>
            Later
          </button>
          <button
            className="update-prompt-btn update-prompt-btn--primary"
            onClick={() => {
              void handleInstall();
            }}
            disabled={installing}
          >
            {installing ? "Installing…" : "Install & Restart"}
          </button>
        </div>
      </div>
    </div>
  );
}
