import { useEffect, useState } from "react";
import { WifiOff } from "lucide-react";

export function OfflineIndicator() {
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== "undefined" ? navigator.onLine : true
  );

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  if (isOnline) return null;

  return (
    <div
      role="status"
      className="fixed bottom-5 left-5 z-50 inline-flex items-center gap-2 rounded-xl bg-[#0F1727] border border-[#3B9EFF]/50 px-3.5 py-2 text-xs font-medium text-[#EAF2FB]"
    >
      <WifiOff className="w-3.5 h-3.5 text-[#60B8FF]" />
      <span>Offline — voice needs an internet connection</span>
    </div>
  );
}
