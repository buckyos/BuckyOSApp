import { describe, expect, it } from "vitest";
import { canReset, startWizard, stepMarks, wizardReducer, type WizardEvent, type WizardState } from "./wizard";

const run = (state: WizardState, ...events: WizardEvent[]) => events.reduce(wizardReducer, state);

describe("the three steps of restoring onto a computer in use", () => {
    it("goes backup, reset, restore", () => {
        let state = startWizard(true);
        expect(state.step).toBe("backup");
        expect(canReset(state)).toBe(false);
        state = run(state, { type: "backup_done" });
        expect(state).toMatchObject({ step: "reset", backup: "done" });
        expect(canReset(state)).toBe(true);
        state = run(state, { type: "reset_done", identityBackup: "/home/a/buckyos_backup/BuckyOS-Identity-x" });
        expect(state).toMatchObject({ step: "restore", identityBackup: "/home/a/buckyos_backup/BuckyOS-Identity-x" });
        state = run(state, { type: "restore_done" });
        expect(state.step).toBe("done");
        expect(stepMarks(state).map(({ mark }) => mark)).toEqual(["done", "done", "done"]);
    });

    it("lets the backup be skipped", () => {
        const state = run(startWizard(true), { type: "backup_skipped" });
        expect(state).toMatchObject({ step: "reset", backup: "skipped" });
        expect(stepMarks(state).map(({ mark }) => mark)).toEqual(["skipped", "current", "later"]);
    });

    it("stays on a step that failed, and it can be tried again", () => {
        let state = run(startWizard(true), { type: "backup_failed" });
        expect(state).toMatchObject({ step: "backup", failed: "backup" });
        expect(stepMarks(state)[0].mark).toBe("failed");
        state = run(state, { type: "backup_done" }, { type: "reset_failed" });
        expect(state).toMatchObject({ step: "reset", failed: "reset" });
        state = run(state, { type: "reset_done", identityBackup: null }, { type: "restore_failed" });
        expect(state).toMatchObject({ step: "restore", failed: "restore" });
        state = run(state, { type: "restore_done" });
        expect(state).toMatchObject({ step: "done", failed: null });
    });

    it("deletes nothing for a backup that cannot be restored", () => {
        const state = run(startWizard(false), { type: "backup_skipped" });
        expect(canReset(state)).toBe(false);
        expect(run(state, { type: "reset_done", identityBackup: null }).step).toBe("reset");
    });

    it("takes no step out of order", () => {
        const start = startWizard(true);
        expect(run(start, { type: "reset_done", identityBackup: null })).toEqual(start);
        expect(run(start, { type: "restore_done" })).toEqual(start);
        const atReset = run(start, { type: "backup_done" });
        expect(run(atReset, { type: "backup_skipped" })).toEqual(atReset);
        expect(run(atReset, { type: "restore_done" })).toEqual(atReset);
    });
});
