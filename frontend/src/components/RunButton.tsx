import { useRef } from "react";
import { Play, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useScrollbarInset } from "@/editor/useScrollbarInset";
import { useDelayed } from "@/lib/useDelayed";
import { cancel, runCurrent } from "@/state/runner";
import { type EditorTab, isRunning } from "@/state/store";
import { keyLabelOf } from "@/state/keymap";

// Run in the editor's corner, and Stop while a statement or script runs.
// It turns to Stop only 300ms into a run: a double-click on Run never
// cancels (the second click is a run, which the runner drops while one is
// in flight), and a quick query never flashes Stop. A page load is not a
// run, so it never shows Stop. A press does not take focus, so the editor
// keeps its caret. Keyed by tab in AppShell: switching tabs starts the
// delay over. It keeps 16px from the right and 12px from the bottom inside
// the editor's scrollbars, so it never covers them (useScrollbarInset).
// Both buttons are opaque out to the border, so no SQL shows through:
// Run's tint is mixed over the editor's background, and bg-clip-border
// fills under the button's transparent border.

export function RunButton({ tab }: { tab: EditorTab }) {
  const stop = useDelayed(isRunning(tab), 300);
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();
  const ref = useRef<HTMLDivElement>(null);
  const inset = useScrollbarInset(ref);

  return (
    <div ref={ref} className="absolute z-10" style={{ right: 16 + inset.right, bottom: 12 + inset.bottom }}>
      {stop ? (
        <Button
          size="sm"
          variant="secondary"
          className="bg-clip-border shadow-sm"
          aria-label="Stop"
          title={`Stop (${keyLabelOf("cancel")})`}
          disabled={tab.stopping}
          onMouseDown={keepFocus}
          onClick={() => cancel(tab.id)}
        >
          <Square className="fill-current" />
          Stop
        </Button>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          className="bg-[color-mix(in_oklab,var(--primary)_10%,var(--background))] bg-clip-border text-primary shadow-sm hover:bg-[color-mix(in_oklab,var(--primary)_15%,var(--background))]"
          aria-label="Run"
          title={`Run statement (${keyLabelOf("run")}) · Run all (${keyLabelOf("run-script")})`}
          onMouseDown={keepFocus}
          onClick={() => void runCurrent("statement")}
        >
          <Play className="fill-current" />
          Run
        </Button>
      )}
    </div>
  );
}
