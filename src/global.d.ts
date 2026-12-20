import type { DesktopUpdateStatus } from "./types";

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
    onUpdateStatus: (
      callback: (payload: DesktopUpdateStatus) => void
    ) => () => void;
  }

  interface Window {
    maverickDesktop?: MaverickDesktopBridge;
  }
}

export {};
