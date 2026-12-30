import React from "react";
import {
    Archive, Check, Copy, Download, ExternalLink, FilePlus, Filter, FolderDown, FolderPlus, Fullscreen, Image, Import,
    Info, Link, ListChecks, LogOut, Minimize2, Pencil, Pin, Plus, RefreshCw, RotateCw, Search, Send, Settings, Share2,
    Star, Trash2, Upload, X, type LucideIcon,
} from "lucide-react";
import { menuImage } from "@buckyos/desktop-shared/appframe/header";

/** Icon names an app may give a menu item (`HeaderMenuItem.icon`), as the Desktop knows them; another name shows none. */
const ICONS: Record<string, LucideIcon> = {
    add: Plus, plus: Plus, new: Plus, "file-plus": FilePlus, "folder-plus": FolderPlus, refresh: RefreshCw, reload: RefreshCw,
    edit: Pencil, delete: Trash2, trash: Trash2, copy: Copy, share: Share2, send: Send, link: Link, download: Download,
    upload: Upload, open: ExternalLink, "external-link": ExternalLink, settings: Settings, info: Info, search: Search,
    filter: Filter, select: ListChecks, star: Star, pin: Pin, archive: Archive, check: Check, close: X, logout: LogOut,
    save: FolderDown, import: Import, image: Image, rotate: RotateCw, fit: Minimize2, fullscreen: Fullscreen,
};

export function headerIcon(icon: string | undefined, size = 16): React.ReactNode {
    const image = menuImage(icon);
    if (image) return <img src={image} alt="" width={size} height={size} />;
    const Icon = icon ? ICONS[icon] : undefined;
    return Icon ? <Icon size={size} aria-hidden="true" /> : undefined;
}

export const hasHeaderIcon = (icon: string | undefined) => Boolean(menuImage(icon) || (icon && icon in ICONS));
