import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { buyerApi } from "../api/client.ts";
import { copy } from "../copy/purchase.ts";
import { DataView } from "./parts.tsx";

interface Widget {
  render(
    host: HTMLElement,
    options: {
      sitekey: string;
      action: string;
      callback: (token: string) => void;
      "expired-callback": () => void;
      "error-callback": () => void;
    },
  ): string;
  remove(id: string): void;
}
declare global {
  interface Window {
    turnstile?: Widget;
  }
}
let loading: Promise<Widget> | undefined;
function loadWidget() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= new Promise<Widget>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error(copy.verifyFailed)));
    script.onerror = () => {
      script.remove();
      reject(new Error(copy.verifyFailed));
    };
    document.head.append(script);
  }).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}
type Body = (token: string) => ReactNode;
function Hosted({ siteKey, action, children }: { siteKey: string; action: string; children: Body }) {
  const host = useRef<HTMLDivElement>(null);
  const [token, setToken] = useState("");
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    let cleanup: (() => void) | undefined;
    void loadWidget()
      .then((widget) => {
        if (!active || !host.current) return;
        const id = widget.render(host.current, {
          sitekey: siteKey,
          action,
          callback: setToken,
          "expired-callback": () => setToken(""),
          "error-callback": () => {
            setToken("");
            setFailed(true);
          },
        });
        cleanup = () => widget.remove(id);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      cleanup?.();
    };
  }, [action, siteKey, attempt]);
  return (
    <>
      <div ref={host} />
      {failed && (
        <div role="alert">
          {copy.verifyFailed}{" "}
          <button
            type="button"
            onClick={() => {
              setToken("");
              setFailed(false);
              setAttempt((a) => a + 1);
            }}
          >
            {copy.retry}
          </button>
        </div>
      )}
      {children(token)}
    </>
  );
}
export function Challenge({ purpose, children }: { purpose: "login" | "queue"; children: Body }) {
  const query = useQuery({
    queryKey: ["challenge"],
    queryFn: ({ signal }) => buyerApi.challenge(signal),
    staleTime: Infinity,
  });
  return (
    <DataView query={query}>
      {(config) =>
        config.local ? (
          children("XXXX.DUMMY.TOKEN.XXXX")
        ) : (
          <Hosted siteKey={config.siteKey} action={config[purpose]}>
            {children}
          </Hosted>
        )
      }
    </DataView>
  );
}
