import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export type Notice = { ok: boolean; message: string };
const Feedback = createContext<(notice: Notice) => void>(() => {});
export const useNotice = () => useContext(Feedback);

export function noticeDuration(text: string) {
  return Math.min(20000, 4000 + 250 * Array.from(text).length);
}
function Toast({ notice, close }: { notice: Notice; close: () => void }) {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const remaining = useRef(noticeDuration(notice.message));
  useEffect(() => {
    if (!notice.ok || hover || focus) return;
    const start = performance.now();
    const timer = setTimeout(close, remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (performance.now() - start));
    };
  }, [close, focus, hover, notice.ok]);
  return (
    <div
      className="toast"
      data-kind={notice.ok ? "success" : "error"}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onFocus={() => setFocus(true)}
      onBlur={() => setFocus(false)}
    >
      <span role={notice.ok ? "status" : "alert"}>{notice.message}</span>
      <button type="button" aria-label="通知を閉じる" onClick={close}>
        ×
      </button>
    </div>
  );
}

const ModalHost = createContext<(element: HTMLElement) => () => void>(() => () => {});
export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [notice, setNotice] = useState<(Notice & { id: number }) | null>(null);
  const [hosts, setHosts] = useState<HTMLElement[]>([]);
  const nextId = useRef(0);
  const show = useCallback((value: Notice) => setNotice({ ...value, id: ++nextId.current }), []);
  const close = useCallback(() => setNotice(null), []);
  const mount = useCallback((element: HTMLElement) => {
    setHosts((current) => [...current, element]);
    return () => setHosts((current) => current.filter((host) => host !== element));
  }, []);
  return (
    <Feedback.Provider value={show}>
      <ModalHost.Provider value={mount}>
        {children}
        {notice && createPortal(<Toast key={notice.id} notice={notice} close={close} />, hosts.at(-1) ?? document.body)}
      </ModalHost.Provider>
    </Feedback.Provider>
  );
}

export function ModalShell({ title, children, dismiss }: { title: string; children: ReactNode; dismiss: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const mount = useContext(ModalHost);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = document.activeElement;
    dialog.showModal();
    const remove = mount(dialog);
    return () => {
      remove();
      dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [mount]);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          dismiss();
          return;
        }
        if (e.key !== "Tab") return;
        const stops = e.currentTarget.querySelectorAll<HTMLElement>(
          'button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),[tabindex="0"]',
        );
        const first = stops[0],
          last = stops[stops.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last?.focus();
        }
        if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }}
    >
      <div
        className="backdrop"
        role="presentation"
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) dismiss();
        }}
      />
      <div className="modal-panel">
        <strong>{title}</strong>
        {children}
      </div>
    </dialog>
  );
}
