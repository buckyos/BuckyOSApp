// Where in a Zone a share can go: the `share` handlers of its content registry, and the workspaces
// that are registered for what it is.
import { matchSelectors, resolveContentHandlers, shareTraits, type ContentDefaults, type ContentRegistry } from "buckyos/content";
import { findApp, type AppCatalog, type AppEntry } from "../apps/catalog";
import type { SharedItem } from "./content";

/** The client writes the files to the Zone itself. */
export const SAVE_HANDLER = "system#share-save";
/** Of those that fit equally: after sending and posting, before keeping it in Files. */
const WORKSPACE_PRIORITY = 82;
/** More workspaces than this are behind "more". */
const SHOWN_WORKSPACES = 3;

export interface ShareTarget {
    /** In `content_defaults.disabled` and among those used before. */
    key: string;
    /** `ShareRequest.handlerId`. */
    handlerId: string;
    /** Null where the client itself takes the share and the Zone has no such app. */
    app: AppEntry | null;
    /** The page an installed app takes shares on. */
    path?: string;
    newWindow?: boolean;
    /** What a workspace calls it. */
    title?: string;
    /** What tells it from another workspace on the list with the same name. */
    apart?: string;
    specificity: number;
    priority: number;
}

function handlerTargets(catalog: AppCatalog, registry: ContentRegistry, defaults: ContentDefaults, items: SharedItem[], userId?: string): ShareTarget[] {
    const apps = catalog.entries.filter((entry) => !entry.workspace);
    const plans = resolveContentHandlers(registry, defaults, items.map(shareTraits), "share", {}, apps.map((entry) => entry.instance));
    return plans.flatMap((plan): ShareTarget[] => {
        const { entry, priority = 0, window } = plan.binding;
        const app = findApp(catalog, entry.type === "builtin" ? entry.target : plan.appInstanceId ?? "", userId) ?? null;
        if (!app && plan.handlerKey !== SAVE_HANDLER) return [];
        return [{
            key: plan.handlerKey,
            handlerId: plan.handlerRef.slice(plan.handlerRef.indexOf("#") + 1),
            app,
            ...(entry.type === "web" ? { path: entry.path } : {}),
            ...(window === "new" ? { newWindow: true } : {}),
            specificity: plan.matched.specificity,
            priority,
        }];
    });
}

function workspaceTargets(catalog: AppCatalog, defaults: ContentDefaults, items: SharedItem[]): ShareTarget[] {
    const workspaces = catalog.entries
        .filter((entry) => entry.share)
        .sort((left, right) => right.share!.openedAt - left.share!.openedAt);
    const found = workspaces.flatMap((app) =>
        app.share!.targets.flatMap((target): (ShareTarget & { app: AppEntry })[] => {
            const key = `${app.id}#${target.id}`;
            const matched = matchSelectors(target.selectors, items.map(shareTraits));
            if (!matched || defaults.disabled.includes(key) || (items.length > 1 && target.to !== "directory")) return [];
            return [{ key, handlerId: target.id, app, title: target.title, specificity: matched.specificity, priority: WORKSPACE_PRIORITY }];
        })
    );
    return found.map((target) => {
        const { title, owner } = target.app.share!;
        const namesakes = found.filter((other) => other.app !== target.app && other.app.share!.title === title);
        if (namesakes.length === 0) return target;
        const alone = owner && namesakes.every((other) => other.app.share!.owner !== owner);
        return { ...target, apart: alone ? owner : [owner, target.app.id].filter(Boolean).join(" · ") };
    });
}

/** Those that fit the content best come first, of these the ones used last. */
export function shareTargets(
    catalog: AppCatalog,
    content: { registry: ContentRegistry; defaults: ContentDefaults } | null,
    items: SharedItem[],
    options: { userId?: string; usedAt?: (key: string) => number } = {}
): ShareTarget[] {
    if (!content) return [];
    const usedAt = options.usedAt ?? (() => 0);
    return [...handlerTargets(catalog, content.registry, content.defaults, items, options.userId), ...workspaceTargets(catalog, content.defaults, items)].sort(
        (left, right) => right.specificity - left.specificity || usedAt(right.key) - usedAt(left.key) || right.priority - left.priority
    );
}

/** The list without the workspaces that are behind "more". */
export function shownTargets(targets: ShareTarget[]): ShareTarget[] {
    const workspaces = targets.filter((target) => target.app?.workspace);
    const hidden = new Set(workspaces.slice(SHOWN_WORKSPACES));
    return targets.filter((target) => !hidden.has(target));
}

const USED_KEY = "buckyos.share.used";
const USED_LIMIT = 100;

function readUsed(): Record<string, number> {
    try {
        const used: unknown = JSON.parse(localStorage.getItem(USED_KEY) ?? "{}");
        return used && typeof used === "object" ? (used as Record<string, number>) : {};
    } catch {
        return {};
    }
}

export function usedTargets(zone: string): (key: string) => number {
    const used = readUsed();
    return (key) => used[`${zone}|${key}`] ?? 0;
}

export function markUsed(zone: string, key: string): void {
    const used = Object.entries({ ...readUsed(), [`${zone}|${key}`]: Date.now() })
        .sort((left, right) => right[1] - left[1])
        .slice(0, USED_LIMIT);
    try {
        localStorage.setItem(USED_KEY, JSON.stringify(Object.fromEntries(used)));
    } catch {
        // Without storage the list keeps its own order.
    }
}
