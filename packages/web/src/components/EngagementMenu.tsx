import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Edit3, MoreHorizontal, Trash2 } from "lucide-react";

interface EngagementMenuProps {
  onEdit: () => void;
  onDelete?: (() => void) | undefined;
}

export function EngagementMenu({ onEdit, onDelete }: EngagementMenuProps) {
  const menuId = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const open = active !== null;
  const label = onDelete ? "Edit or delete engagement" : "Edit engagement";
  const items = [
    { label: "Edit Engagement", icon: Edit3, action: onEdit, style: "text-ink hover:bg-surface-hover" },
    ...(onDelete ? [{
      label: "Delete Engagement",
      icon: Trash2,
      action: onDelete,
      style: "mt-1 border-t border-border-soft font-medium text-danger hover:bg-danger-surface",
    }] : []),
  ];

  useLayoutEffect(() => {
    if (active !== null) root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[active]?.focus();
  }, [active]);

  useEffect(() => {
    if (!open) return;
    function dismissOutside(event: Event) {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setActive(null);
    }
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside);
    };
  }, [open]);

  function close() {
    // A dialog opened from the menu must return to the persistent trigger.
    trigger.current?.focus();
    setActive(null);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const last = items.length - 1;
    if (event.key === "ArrowDown") setActive(active === null || active === last ? 0 : active + 1);
    else if (event.key === "ArrowUp") setActive(active === null || active === 0 ? last : active - 1);
    else if (open && event.key === "Home") setActive(0);
    else if (open && event.key === "End") setActive(last);
    else if (open && event.key === "Escape") close();
    else if (open && event.key === "Tab") {
      close();
      return; // Continue in the page's normal tab order from the trigger.
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <div ref={root} className="flex" onKeyDown={handleKeyDown}>
      <button
        ref={trigger}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setActive(open ? null : 0)}
        className="rounded p-1 text-ink-muted hover:bg-surface-hover hover:text-ink"
      >
        <MoreHorizontal className="h-3.5 w-3.5" />
      </button>
      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label="Engagement actions"
          className="absolute right-3 top-12 z-30 w-44 rounded-xl border border-border bg-surface-raised p-1 shadow-lg"
        >
          {items.map(({ label, icon: Icon, action, style }) => (
            <button
              key={label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                close();
                action();
              }}
              className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs focus:bg-surface-hover ${style}`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
