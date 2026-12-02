// The server's build status and which Tandem this page talks to (`/api/version`): the real one, or Tandem Next,
// the sprint test build (`npm run next`, #52).
import { useEffect, useState } from "react";

export interface VersionInfo {
  pending: boolean;
  reason: "restart" | "build" | null;
  /** "next": this is Tandem Next, the sprint test build (`npm run next`, #52) */
  instance?: "next" | null;
  build?: number | null;
}

/** Polls the server's build stamp against the checkout; the chip shows only while an update is pending. */
export function useVersion() {
  const [v, setV] = useState<VersionInfo | null>(null);
  useEffect(() => {
    const load = () =>
      fetch("/api/version")
        .then((r) => r.json() as Promise<VersionInfo>)
        .then(setV)
        .catch(() => {});
    void load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, []);
  return v;
}
