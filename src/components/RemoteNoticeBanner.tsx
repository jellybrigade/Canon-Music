import { Megaphone, X } from "lucide-react";
import type { RemoteNotice } from "../clients/notice";
import { openExternalUrl } from "../lib/openExternalUrl";
import "./RemoteNoticeBanner.css";

interface Props {
  notice: RemoteNotice;
  onDismiss: () => void;
}

export function RemoteNoticeBanner({ notice, onDismiss }: Props) {
  const { link } = notice;
  return (
    <div className="remote-notice-banner">
      <Megaphone size={16} className="remote-notice-banner-icon" />
      <span className="remote-notice-banner-message">{notice.message}</span>
      {link && (
        <button className="btn-bare remote-notice-banner-link" onClick={() => void openExternalUrl(link.href)}>
          Open {link.host}
        </button>
      )}
      <button className="btn-bare remote-notice-banner-dismiss" onClick={onDismiss} aria-label="Dismiss notice">
        <X size={14} />
      </button>
    </div>
  );
}
