import type { DesktopUpdateStatus } from "./types";

export interface DesktopDisplayInfo {
  index: number;
  id: number;
  width: number;
  height: number;
  isPrimary: boolean;
}

export interface DesktopDisplaysState {
  displays: DesktopDisplayInfo[];
  activeDisplayIndex: number;
  workDisplayIndex: number;
}

declare global {
  interface MaverickDesktopBridge {
    isDesktopApp: boolean;
    getVersion: () => Promise<string>;
    checkForUpdates: () => Promise<
      DesktopUpdateStatus | { ok: boolean } | undefined
    >;
    installUpdate: () => Promise<void>;
    minimizeWindow?: () => Promise<void>;
    closeApp?: () => Promise<void>;
    openConfigFile?: () => Promise<void>;
    getDisplays?: () => Promise<DesktopDisplaysState>;
    moveToDisplay?: (
      displayNumber: number
    ) => Promise<DesktopDisplaysState & { ok: boolean; message?: string }>;
    onDisplayChange?: (
      callback: (payload: DesktopDisplaysState) => void
    ) => () => void;
    onUpdateStatus: (
      callback: (payload: DesktopUpdateStatus) => void
    ) => () => void;
    onForceLock?: (callback: () => void) => () => void;
  }

  interface Window {
    maverickDesktop?: MaverickDesktopBridge;
  }
}

export {};
