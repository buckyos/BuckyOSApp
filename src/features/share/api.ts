import { invoke } from "@tauri-apps/api/core";

export const SHARE_EVENT = "share://incoming";
export const PROGRESS_EVENT = "share://progress";

/** Lets this view, and no other, read the files of a share; false when the share is gone. */
export const giveShare = (id: string, view: string) => invoke<boolean>("share_give", { id, view });
export const dropShare = (id: string) => invoke<void>("share_drop", { id });
/** Writes the files to `Downloads` in the Zone and returns their paths there; after a failure it goes on where it stopped. */
export const saveShare = (id: string, zone: string) => invoke<string[]>("share_save", { id, zone });
export const stopSaving = (id: string) => invoke<void>("share_stop", { id });
