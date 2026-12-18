import { create } from "zustand";

export interface NoticeAction {
  label: string;
  run: () => void;
}

interface DismissibleNoticeState {
  notice: { message: string; action?: NoticeAction } | null;
  report: (message: string, action?: NoticeAction) => void;
  dismiss: () => void;
}

export const useDismissibleNoticeStore = create<DismissibleNoticeState>((set) => ({
  notice: null,
  report: (message, action) => set((s) => (s.notice?.message === message ? s : { notice: { message, action } })),
  dismiss: () => set({ notice: null }),
}));
