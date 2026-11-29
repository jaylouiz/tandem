// The app's menu (ADR 0005, #17): a button that opens a short list of actions, used for what is rarely needed on a Card. Base UI gives the
// behaviour (roles, arrow keys, Home/End, typeahead, Esc closes and returns focus to the button, a click outside closes); the look is our
// classes (`menu`, `menu-item` in styles.css). While it is open it is a layer of its own, like a dialog: the window key table stays out.
// An item shows the single key that runs it with the menu closed (`keys`); `onKey` lets that same key run it while the menu is open.
import { Menu as Base } from "@base-ui/react/menu";
import { createContext, useContext, useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { layer } from "./Dialog.tsx";

const Tick = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M3 8.5 6.5 12 13 4.5" />
  </svg>
);

/** Closes the menu an item sits in: an item that ran closes it, whatever kind it is (the library keeps a radio item's menu open). */
const CloseCtx = createContext<() => void>(() => {});

export interface MenuProps {
  /** the popup's accessible name */
  label: string;
  /** the button (one element that takes a ref and props); it keeps its own `aria-label` */
  trigger: ReactElement<Record<string, unknown>>;
  /** a plain key pressed while the menu is open: return true when it ran something (the menu then closes) */
  onKey?: (key: string) => boolean;
  testId?: string;
  children: ReactNode;
}

export function Menu({ label, trigger, onKey, testId, children }: MenuProps) {
  const [open, setOpen] = useState(false);
  const keyRef = useRef(onKey);
  keyRef.current = onKey;
  useEffect(() => {
    if (!open) return;
    layer.enter();
    // The keys of an open menu are heard on the document, not on the popup: while the menu is open the window key table is out, so a key that
    // reached the document with focus not (yet or any more) in the popup (the library moves it in a few ms after the items show, #35) ran nothing
    // and left the menu open (#26). Capture, so the library's own typeahead never sees a key that ran an item.
    const onDown = (e: KeyboardEvent) => {
      layer.mark(e);
      const at = e.target instanceof HTMLElement ? e.target : null;
      if (e.repeat || (at?.closest("input, textarea, [contenteditable]") && !at.closest(".menu"))) return; // a held key runs an item once; a field outside keeps its letters
      if (e.metaKey || e.ctrlKey || e.altKey || e.key.length !== 1 || !keyRef.current?.(e.key)) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("keydown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onDown, true);
      layer.leave();
    };
  }, [open]);
  return (
    <Base.Root open={open} onOpenChange={setOpen}>
      <Base.Trigger render={trigger} />
      <Base.Portal>
        <Base.Positioner side="bottom" align="end" sideOffset={4} className="menu-pos">
          <Base.Popup
            className="menu"
            aria-label={label}
            data-testid={testId}
          >
            <CloseCtx.Provider value={() => setOpen(false)}>{children}</CloseCtx.Provider>
          </Base.Popup>
        </Base.Positioner>
      </Base.Portal>
    </Base.Root>
  );
}

interface ItemProps {
  /** the key cap shown at the item's end */
  keys?: string;
  /** why the item does nothing right now: it is disabled and says so under its label (`quiet`: disabled only, its group's note says why) */
  why?: string | null;
  quiet?: boolean;
  onSelect: () => void;
  testId?: string;
  children: ReactNode;
}

const body = (children: ReactNode, why: string | null | undefined, keys: string | undefined) => (
  <>
    <span className="menu-label">
      {children}
      {why && <span className="menu-why">{why}</span>}
    </span>
    {keys && <kbd>{keys}</kbd>}
  </>
);

export function MenuItem({ keys, why, onSelect, testId, children }: ItemProps) {
  const close = useContext(CloseCtx);
  const run = () => (onSelect(), close());
  return (
    <Base.Item className="menu-item" disabled={!!why} onClick={run} data-testid={testId}>
      <span className="menu-check" aria-hidden />
      {body(children, why, keys)}
    </Base.Item>
  );
}

/**
 * A group of items under a small heading; with `value` its items are radio items and the one whose `value` matches is checked.
 * `note`: one line under the heading (why none of its items applies, said once instead of under each).
 */
export function MenuGroup({ label, value, note, children }: { label: string; value?: string | null; note?: string | null; children: ReactNode }) {
  const head = (
    <Base.GroupLabel className="menu-head">
      {label}
      {note && <span className="menu-note">{note}</span>}
    </Base.GroupLabel>
  );
  return value === undefined ? (
    <Base.Group>
      {head}
      {children}
    </Base.Group>
  ) : (
    // the value is the caller's (the Card's own state, changed by the item's `onSelect`): the group never keeps one of its own
    <Base.Group>
      {head}
      <Base.RadioGroup value={value ?? ""}>{children}</Base.RadioGroup>
    </Base.Group>
  );
}

export function MenuRadio({ value, keys, why, quiet, onSelect, testId, children }: ItemProps & { value: string }) {
  const close = useContext(CloseCtx);
  const run = () => (onSelect(), close());
  return (
    <Base.RadioItem className="menu-item" value={value} disabled={!!why} closeOnClick onClick={run} data-testid={testId}>
      <span className="menu-check" aria-hidden>
        <Base.RadioItemIndicator>
          <Tick />
        </Base.RadioItemIndicator>
      </span>
      {body(children, quiet ? null : why, keys)}
    </Base.RadioItem>
  );
}

/** An item that is a link (opens elsewhere). */
export function MenuLink({ href, keys, children }: { href: string; keys?: string; children: ReactNode }) {
  return (
    <Base.LinkItem className="menu-item" href={href} target="_blank" rel="noreferrer" closeOnClick>
      <span className="menu-check" aria-hidden />
      {body(children, null, keys)}
    </Base.LinkItem>
  );
}

export const MenuSeparator = () => <Base.Separator className="menu-sep" />;
