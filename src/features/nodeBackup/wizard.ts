// Restoring onto a computer whose BuckyOS is in use: back it up (or not), reset it, then restore
// (§3.12). Each step only opens once the one before is done.

export type WizardStep = "backup" | "reset" | "restore" | "done";

export interface WizardState {
    step: WizardStep;
    /** How step 1 ended; null while it has not. */
    backup: "done" | "skipped" | null;
    /** Where the reset put the identity files of the old Zone. */
    identityBackup: string | null;
    /** The backup to restore passed `inspect` and belongs to the active identity. */
    ready: boolean;
    /** The last step that failed; it can be tried again. */
    failed: WizardStep | null;
}

export type WizardEvent =
    | { type: "backup_done" }
    | { type: "backup_skipped" }
    | { type: "backup_failed" }
    | { type: "reset_done"; identityBackup: string | null }
    | { type: "reset_failed" }
    | { type: "restore_done" }
    | { type: "restore_failed" };

export function startWizard(ready: boolean): WizardState {
    return { step: "backup", backup: null, identityBackup: null, ready, failed: null };
}

/** Whether the reset may start: nothing is deleted for a backup that cannot be restored. */
export function canReset(state: WizardState): boolean {
    return state.step === "reset" && state.ready;
}

export function wizardReducer(state: WizardState, event: WizardEvent): WizardState {
    switch (event.type) {
        case "backup_done":
        case "backup_skipped":
            if (state.step !== "backup") return state;
            return { ...state, step: "reset", backup: event.type === "backup_done" ? "done" : "skipped", failed: null };
        case "backup_failed":
            return state.step === "backup" ? { ...state, failed: "backup" } : state;
        case "reset_done":
            if (!canReset(state)) return state;
            return { ...state, step: "restore", identityBackup: event.identityBackup, failed: null };
        case "reset_failed":
            return state.step === "reset" ? { ...state, failed: "reset" } : state;
        case "restore_done":
            return state.step === "restore" ? { ...state, step: "done", failed: null } : state;
        case "restore_failed":
            return state.step === "restore" ? { ...state, failed: "restore" } : state;
    }
}

/** The three numbered steps as the header shows them. */
export function stepMarks(state: WizardState): { step: Exclude<WizardStep, "done">; mark: "done" | "skipped" | "current" | "failed" | "later" }[] {
    const order: Exclude<WizardStep, "done">[] = ["backup", "reset", "restore"];
    const at = state.step === "done" ? order.length : order.indexOf(state.step);
    return order.map((step, index) => ({
        step,
        mark:
            index < at
                ? step === "backup" && state.backup === "skipped"
                    ? "skipped"
                    : "done"
                : index === at
                  ? state.failed === step
                      ? "failed"
                      : "current"
                  : "later",
    }));
}
