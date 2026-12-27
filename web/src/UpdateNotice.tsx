import { useEffect, useState } from "react";
import { Button } from "./ui";

/** An open tab keeps running the code it loaded. Reloading is left to the person: it drops typed text and one-time tokens. */
export function UpdateNotice() {
  const [stale, setStale] = useState(false);
  useEffect(() => {
    // The build renames this script when the page's code or styles change. The dev server has none under /assets/.
    const mine = document.querySelector('script[src^="/assets/"]')?.getAttribute("src");
    if (!mine) return;
    const check = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        // The query keeps the service worker from overwriting its offline copy of "/" with a page whose assets it never cached.
        const r = await fetch("/?update-check", { cache: "no-store" });
        const html = r.ok ? await r.text() : "";
        if (html.includes("/assets/")) setStale(!html.includes(`"${mine}"`));
      } catch { /* offline: the next check asks again */ }
    };
    document.addEventListener("visibilitychange", check);
    const t = setInterval(check, 60_000);
    return () => { document.removeEventListener("visibilitychange", check); clearInterval(t); };
  }, []);
  if (!stale) return null;
  return (
    <div role="status" className="flex items-center justify-center gap-3 border-b border-border bg-card px-4 py-2 text-body-sm text-foreground">
      Parley was updated.
      <Button small variant="outline" onClick={() => window.location.reload()}>Reload</Button>
    </div>
  );
}
