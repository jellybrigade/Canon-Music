import { useDismissibleNoticeStore } from "../store/dismissibleNotice";

export function DismissibleNotice() {
  const notice = useDismissibleNoticeStore((s) => s.notice);
  const dismiss = useDismissibleNoticeStore((s) => s.dismiss);
  if (!notice) return null;
  const { action } = notice;
  return (
    <div className="normalizing-bar" role="status">
      {notice.message}
      {action && (
        <button
          className="normalizing-bar__action"
          onClick={() => {
            action.run();
            dismiss();
          }}
        >
          {action.label}
        </button>
      )}
      <button className="normalizing-bar__dismiss" onClick={dismiss}>
        Dismiss
      </button>
    </div>
  );
}
