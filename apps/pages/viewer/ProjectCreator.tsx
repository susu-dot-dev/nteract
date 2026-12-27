import * as dialogMachine from "./container-dialog-machine.ts";
import { exceptionMessage } from "./error-message.ts";
// New Project: a title and an optional description, then create_project.
// On success the caller opens the new Project.
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { ContainerDialog, useContainerDialog } from "./ContainerDialog.tsx";
import { formReady, initialCreate } from "./container-dialog-machine.ts";
import { createProject } from "./container-actions.ts";

export type ToolCaller = (name: string, args?: Record<string, unknown>) => Promise<unknown>;
export type ProjectCreatorProps = {
  tool: ToolCaller;
  defaultVisibility?: "private" | "organization";
  onClose: () => void;
  onCreated: (result: unknown) => void;
};

export function ProjectCreator({
  tool,
  defaultVisibility,
  onClose,
  onCreated,
}: ProjectCreatorProps) {
  const [state, dispatch] = useContainerDialog<
    dialogMachine.CreateDialogState,
    dialogMachine.ContainerDialogEvent,
    dialogMachine.ContainerDialogEffect<dialogMachine.CreateDialogState["form"]>
  >(
    initialCreate(),
    (effect, send) => {
      if (effect.type === "write")
        createProject(tool, effect.form, effect.attempt).then(
          (result) => send({ type: "succeeded", result }),
          (error) =>
            send({
              type: "failed",
              message: exceptionMessage(error),
              attempt:
                error && typeof error === "object" && "attempt" in error
                  ? (error.attempt as import("./container-dialog-machine.ts").DialogAttempt | null)
                  : null,
            }),
        );
      else if (effect.type === "finish") onCreated(effect.result);
      else if (effect.type === "dismiss") onClose();
    },
    dialogMachine,
  );
  const submitting = state.name !== "editing";
  return (
    <ContainerDialog title="New Project" dispatch={dispatch}>
      <form
        className="container-form"
        onSubmit={(event) => {
          event.preventDefault();
          dispatch({ type: "submit" });
        }}
      >
        <label className="container-field">
          <span>Title</span>
          <Input
            className="text-base sm:text-sm"
            value={state.form.title}
            maxLength={200}
            required
            disabled={submitting}
            onChange={(event) => dispatch({ type: "edit", form: { title: event.target.value } })}
          />
        </label>
        <label className="container-field">
          <span>
            Description <span className="muted">(optional)</span>
          </span>
          <Textarea
            className="resize-y text-base sm:text-sm"
            rows={3}
            maxLength={2000}
            value={state.form.description}
            disabled={submitting}
            onChange={(event) =>
              dispatch({ type: "edit", form: { description: event.target.value } })
            }
          />
        </label>
        {defaultVisibility !== undefined && (
          <label className="container-field">
            <span>Sharing</span>
            <div className="relative">
              <select
                className="flex h-9 w-full appearance-none rounded-md border border-input bg-transparent py-1.5 pl-3 pr-9 text-base shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:text-sm"
                value={state.form.visibility ?? defaultVisibility}
                disabled={submitting}
                onChange={(event) =>
                  dispatch({
                    type: "edit",
                    form: {
                      visibility: event.target.value === "private" ? "private" : "organization",
                    },
                  })
                }
              >
                <option value="organization">Shared with your organization</option>
                <option value="private">Private (only you)</option>
              </select>
              <ChevronDown
                className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 opacity-50"
                aria-hidden="true"
              />
            </div>
          </label>
        )}
        {state.error && (
          <p className="error picker-error" role="alert">
            {state.error}
          </p>
        )}
        <div className="container-actions">
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={() => dispatch({ type: "close" })}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={submitting || !formReady("create", state.form)}>
            {submitting ? "Creating…" : "Create Project"}
          </Button>
        </div>
      </form>
    </ContainerDialog>
  );
}
