import { useEffect, useState } from "react";
import { api, ApiError, type AuthState, type Me } from "./api";
import { NewPassword, ResetInfo, Setup, SignIn } from "./auth/AuthScreens";
import { Shell } from "./Shell";
import { UpdateNotice } from "./UpdateNotice";
import { Alert, Logo } from "./ui";

type View = "signin" | "setup" | "reset";

function AuthShell({ children, insecure }: { children: React.ReactNode; insecure: boolean }) {
  return (
    <div className="flex flex-1 flex-col bg-background text-foreground">
      {insecure && (
        <div role="status" className="border-b border-status-failed bg-status-failed-soft px-4 py-2 text-body-sm">
          <b>Not secure.</b> This server is on plain HTTP, so your sign-in cookie can be read on the network. Use it only for testing.
        </div>
      )}
      <div className="flex flex-1 items-center justify-center overflow-y-auto px-4 py-6">
        <div className="flex w-full max-w-[400px] flex-col gap-4">
          <Logo />
          {children}
        </div>
      </div>
    </div>
  );
}

export function App() {
  // Outside the screens, so switching or signing in never remounts it.
  // On desktop the signed-in app is exactly one window high, so its panes scroll and the page does not.
  return <div className="flex min-h-dvh flex-col lg:has-[[data-shell]]:h-dvh"><UpdateNotice /><Screens /></div>;
}

function Screens() {
  const [state, setState] = useState<AuthState | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [view, setView] = useState<View>("signin");
  const [notice, setNotice] = useState("");
  const [failed, setFailed] = useState(false);
  const token = window.location.pathname === "/reset" ? new URLSearchParams(window.location.search).get("token") : null;

  useEffect(() => {
    (async () => {
      try {
        const st = await api<AuthState>("/auth/state");
        if (st.setup_required) setView("setup");
        else try {
          setMe(await api<Me>("/auth/me"));
        } catch (x) {
          if (!(x instanceof ApiError && x.status === 401)) throw x;
        }
        // Last: a screen shows once this is set, and a signed-in person must never be shown the sign-in form first.
        setState(st);
      } catch {
        setFailed(true);
      }
    })();
  }, []);

  if (failed) return <AuthShell insecure={false}><Alert>Could not reach the Parley server.</Alert></AuthShell>;
  if (!state) return null;

  const signedIn = (m: Me) => {
    if (token) history.replaceState(null, "", "/");
    setMe(m);
  };

  if (me) {
    return <Shell me={me} insecure={state.insecure_http} onSignedOut={() => {
      setMe(null);
      setView("signin");
      setNotice("You signed out of this device. Other devices stay signed in.");
    }} />;
  }

  return (
    <AuthShell insecure={state.insecure_http}>
      {token ? (
        <NewPassword token={token} onDone={signedIn} />
      ) : view === "setup" ? (
        <Setup onDone={signedIn} goSignin={() => setView("signin")} />
      ) : view === "reset" ? (
        <ResetInfo goSignin={() => setView("signin")} />
      ) : (
        <SignIn onSignedIn={signedIn} goReset={() => setView("reset")} goSetup={state.setup_required ? () => setView("setup") : undefined} notice={notice} />
      )}
    </AuthShell>
  );
}
