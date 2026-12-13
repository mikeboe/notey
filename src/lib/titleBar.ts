import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "./backend";

/** macOS app windows draw no title bar: the traffic lights overlay the app's top bar (tauri.conf.json). */
export const OVERLAY_TITLE_BAR = isTauri && /Mac/.test(navigator.userAgent);

/** Whether the traffic lights are showing, so the top bar leaves room for them (hidden in full screen). */
export function useTrafficLights(): boolean {
  const [shown, setShown] = useState(OVERLAY_TITLE_BAR);
  useEffect(() => {
    if (!OVERLAY_TITLE_BAR) return;
    const w = getCurrentWindow();
    let live = true;
    const check = () => void w.isFullscreen().then((fs) => live && setShown(!fs), () => {});
    check();
    const un = w.onResized(check);
    return () => {
      live = false;
      void un.then((f) => f());
    };
  }, []);
  return shown;
}
