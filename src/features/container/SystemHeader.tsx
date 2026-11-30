// The phone's one title row (buckyos proposals/mobile-app-frame §3): drawn by the client over an app's
// content view, a tab's view or one of its own pages, from the shared model (`@buckyos-desktop/appframe`).
//   [avatar | back] [list?]  title ▾ / subtitle  ( search? | more | minimize )   + second row (tabs, path, address)
// `immersive` floats its controls (glass) over the content, which starts at the top of the screen; the
// parts that take touches are kept from the content view below (`useBlock`). `standard` is one opaque block.
import React from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Ellipsis, Globe, Lock, Minus, PanelLeft, Search, X } from "lucide-react";
import type { HeaderEvent, HeaderSecondRow } from "buckyos/app-frame";
import type { HeaderMenuEntry, HeaderModel } from "@buckyos-desktop/appframe/header.ts";
import { Avatar } from "../../components/ui/Avatar";
import { Menu, type MenuItem } from "../../components/ui/Menu";
import { Dot } from "../../components/ui/States";
import { useI18n } from "../../i18n";
import { overlays } from "../content/mobileViews";
import { useBack, useBlock } from "../content/useOverlay";
import { useDidContext } from "../did/DidContext";
import { getIdentityAvatar, getIdentityDid, getIdentityDisplayName } from "../did/identityView";
import { avatarDisplayUrl } from "../did/ownerDocument";
import { headerIcon } from "./headerIcons";
import { systemDrawer } from "./drawer";
import "./container.css";

/** Items the client puts at the start of a page's title menu carry this before their id. */
export const CLIENT_TITLE_ITEM = "client:";

export interface SystemHeaderProps {
    model: HeaderModel;
    onBack: () => void;
    /** Without it there is no minimize button (a tab, Home). */
    onMinimize?: () => void;
    onEvent: (event: HeaderEvent) => void;
    /** An entry of the "more" menu was chosen (an app's or the client's own). */
    onMenu: (entry: Extract<HeaderMenuEntry, { item: unknown }>) => void;
    /** Content runs under an immersive row: the fade shows. */
    scrolled?: boolean;
    /** The content scrolls on: an immersive second row steps aside. */
    secondRowHidden?: boolean;
    /** The row floats over a content view, whose touches it must not take where it shows nothing. */
    overView?: boolean;
    /** The row's height from the top of the screen (second row included), as it changes. */
    onHeight?: (height: number) => void;
    /** The client's own pages: controls of the page before the capsule. */
    actions?: React.ReactNode;
    testId?: string;
}

/** Keeps the touches of a part of the row from the view below. */
function Blocked({
    overView,
    className,
    children,
    as: As = "div",
    ...rest
}: { overView: boolean; className?: string; children: React.ReactNode; as?: "div" | "span" } & React.HTMLAttributes<HTMLElement>) {
    const ref = React.useRef<HTMLElement | null>(null);
    useBlock(ref as React.RefObject<Element | null>, overView);
    return (
        <As ref={ref as React.Ref<HTMLDivElement>} className={className} {...rest}>
            {children}
        </As>
    );
}

export const HeaderAvatar: React.FC<{ onClick?: () => void }> = ({ onClick }) => {
    const { t } = useI18n();
    const { activeDid } = useDidContext();
    const name = getIdentityDisplayName(activeDid) || t("common.account.unnamed");
    return (
        <button
            type="button"
            className="sys-round sys-avatar"
            aria-label={t("container.drawer")}
            onClick={onClick ?? (() => systemDrawer.open())}
            data-testid="header-avatar"
        >
            <Avatar src={avatarDisplayUrl(getIdentityAvatar(activeDid))} name={name} id={getIdentityDid(activeDid)} size={38} />
        </button>
    );
};

function HeaderSearch({
    placeholder,
    initial,
    onChange,
    onClose,
}: {
    placeholder: string;
    initial: string;
    onChange: (value: string) => void;
    onClose: () => void;
}) {
    const { t } = useI18n();
    const [value, setValue] = React.useState(initial);
    const close = () => {
        if (value) onChange("");
        onClose();
    };
    useBack(true, close);
    return (
        <div className="sys-searching" data-testid="header-search">
            <button type="button" className="sys-pill sys-cancel" onClick={close}>
                {t("container.cancel")}
            </button>
            <label className="sys-pill sys-search-field">
                <Search size={16} aria-hidden="true" />
                <input
                    type="text"
                    role="searchbox"
                    value={value}
                    autoFocus
                    enterKeyHint="search"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder={placeholder || t("container.search")}
                    aria-label={placeholder || t("container.search")}
                    onChange={(event) => {
                        setValue(event.target.value);
                        onChange(event.target.value);
                    }}
                />
                {value ? (
                    <button
                        type="button"
                        aria-label={t("ui.close")}
                        onClick={() => {
                            setValue("");
                            onChange("");
                        }}
                    >
                        <X size={15} />
                    </button>
                ) : null}
            </label>
        </div>
    );
}

function SecondRow({
    row,
    kind,
    hidden,
    overView,
    onEvent,
}: {
    row: HeaderSecondRow;
    kind: HeaderModel["kind"];
    hidden: boolean;
    overView: boolean;
    onEvent: (event: HeaderEvent) => void;
}) {
    const { t } = useI18n();
    const [pinned, setPinned] = React.useState(false);
    const away = kind === "immersive" && hidden && !pinned;
    const ref = React.useRef<HTMLDivElement | null>(null);
    const scroller = React.useRef<HTMLDivElement | null>(null);
    useBlock(ref, overView && !away);
    const key = row.kind === "address" ? row.value : row.items.map((item) => `${item.id}${item.active ? "*" : ""}`).join("/");
    React.useLayoutEffect(() => {
        const el = scroller.current;
        if (!el) return;
        if (row.kind === "path") el.scrollLeft = el.scrollWidth;
        else el.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }, [key, row.kind]);
    const [address, setAddress] = React.useState(row.kind === "address" ? row.value : "");
    const typing = React.useRef(false);
    React.useEffect(() => {
        if (row.kind === "address" && !typing.current) setAddress(row.value);
    }, [row]);
    return (
        <div
            ref={ref}
            className="sys-second"
            data-kind={row.kind}
            data-hidden={away || undefined}
            aria-hidden={away || undefined}
            data-testid="header-second-row"
            onTransitionEnd={() => overView && overlays.update()}
        >
            {row.kind === "tabs" ? (
                <div ref={scroller} className="sys-tabs" role="tablist" data-testid="header-tabs">
                    {row.items.map((item) => (
                        <button
                            key={item.id}
                            type="button"
                            role="tab"
                            aria-selected={item.active === true}
                            onClick={() => onEvent({ kind: "item", id: item.id })}
                        >
                            {item.label}
                        </button>
                    ))}
                </div>
            ) : row.kind === "path" ? (
                <nav ref={scroller} className="sys-path" aria-label={t("container.path")} data-testid="header-path">
                    {row.items.map((item, index) => {
                        const last = index === row.items.length - 1;
                        return (
                            <React.Fragment key={item.id}>
                                {index > 0 ? <ChevronRight size={14} aria-hidden="true" /> : null}
                                <button type="button" aria-current={last ? "page" : undefined} onClick={() => !last && onEvent({ kind: "item", id: item.id })}>
                                    {item.label}
                                </button>
                            </React.Fragment>
                        );
                    })}
                </nav>
            ) : (
                <form
                    className="sys-address"
                    data-loading={row.loading || undefined}
                    data-testid="header-address"
                    onSubmit={(event) => {
                        event.preventDefault();
                        onEvent({ kind: "address", value: address.trim() });
                        (event.currentTarget.querySelector("input") as HTMLInputElement | null)?.blur();
                    }}
                >
                    {row.secure ? <Lock size={14} aria-hidden="true" /> : <Globe size={14} aria-hidden="true" />}
                    <input
                        type="text"
                        inputMode="url"
                        enterKeyHint="go"
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                        value={address}
                        placeholder={row.placeholder || t("container.address")}
                        aria-label={row.placeholder || t("container.address")}
                        onChange={(event) => setAddress(event.target.value)}
                        onFocus={(event) => {
                            typing.current = true;
                            setPinned(true);
                            event.currentTarget.select();
                        }}
                        onBlur={() => {
                            typing.current = false;
                            setPinned(false);
                            setAddress(row.value);
                        }}
                    />
                    {row.loading ? <span className="sys-progress" aria-hidden="true" /> : null}
                </form>
            )}
        </div>
    );
}

export const SystemHeader: React.FC<SystemHeaderProps> = ({
    model,
    onBack,
    onMinimize,
    onEvent,
    onMenu,
    scrolled = false,
    secondRowHidden = false,
    overView = false,
    onHeight,
    actions,
    testId = "system-header",
}) => {
    const { t } = useI18n();
    const [searching, setSearching] = React.useState(false);
    const [titleAt, setTitleAt] = React.useState<{ x: number; y: number } | null>(null);
    const [moreAt, setMoreAt] = React.useState<{ x: number; y: number } | null>(null);
    const headerRef = React.useRef<HTMLElement | null>(null);
    const floating = model.kind === "immersive" && overView;
    const searchOpen = searching && model.search !== null;
    const minimize = model.minimize && onMinimize;
    const capsule = !searchOpen && (model.search !== null || model.menu.length > 0 || minimize);
    const subtitle = [model.zone?.name, model.subtitle].filter(Boolean).join(" · ");

    React.useLayoutEffect(() => {
        const header = headerRef.current;
        if (!header || !onHeight) return;
        const report = () => onHeight(Math.round(header.getBoundingClientRect().bottom));
        report();
        const observer = new ResizeObserver(report);
        observer.observe(header);
        return () => observer.disconnect();
    }, [onHeight]);

    const menuItems: MenuItem[] = model.menu.flatMap((entry, index): MenuItem[] => {
        if (entry.source === "separator") return [];
        const separated = model.menu[index - 1]?.source === "separator";
        return [
            {
                id: `${entry.source}-${entry.item.id}`,
                label: entry.item.label,
                tone: entry.item.danger ? "danger" : undefined,
                icon: headerIcon(entry.item.icon),
                separated,
                ...(entry.item.active ? { checked: true } : {}),
                onSelect: () => onMenu(entry),
            },
        ];
    });
    const clientItem = (id: string | undefined) => id?.startsWith(CLIENT_TITLE_ITEM) === true;
    const titleItems: MenuItem[] = model.titleMenu.map((item, index) => ({
        id: item.id,
        label: item.label,
        icon: headerIcon(item.icon),
        tone: item.danger ? "danger" : undefined,
        checked: item.active === true,
        // The client's choices and the page's own are two groups.
        separated: index > 0 && clientItem(model.titleMenu[index - 1].id) !== clientItem(item.id),
        onSelect: () => onEvent({ kind: "title", id: item.id }),
    }));
    const at = (event: React.MouseEvent<HTMLElement>, side: "left" | "right") => {
        const box = event.currentTarget.getBoundingClientRect();
        return { x: side === "left" ? box.left : box.right, y: box.bottom + 6 };
    };

    const titleContent = (
        <>
            <span className="sys-title-line">
                <span className="sys-title-text" data-testid="header-title">
                    {model.title}
                </span>
                {model.titleMenu.length > 0 ? <ChevronDown size={16} aria-hidden="true" /> : null}
            </span>
            {subtitle ? (
                <span className="sys-subtitle" data-testid="header-subtitle">
                    {model.zone ? <Dot color={model.zone.color ?? "var(--zone-mark)"} /> : null}
                    <span>{subtitle}</span>
                </span>
            ) : null}
        </>
    );

    return (
        <header ref={headerRef} className="sys-header" data-kind={model.kind} data-testid={testId}>
            {model.kind === "immersive" ? <div className="sys-fade" data-show={scrolled || undefined} aria-hidden="true" /> : null}
            <div className="sys-row">
                {searchOpen && model.search ? (
                    <Blocked overView={floating} className="sys-search-wrap">
                        <HeaderSearch
                            placeholder={model.search.placeholder}
                            initial={model.search.value}
                            onChange={(value) => onEvent({ kind: "search", value })}
                            onClose={() => setSearching(false)}
                        />
                    </Blocked>
                ) : (
                    <>
                        <Blocked overView={floating} as="span" className="sys-lead">
                            {model.lead === "avatar" ? (
                                <HeaderAvatar />
                            ) : (
                                <button
                                    type="button"
                                    className="sys-round"
                                    aria-label={model.leadMinimizes ? t("container.minimize") : t("common.back")}
                                    onClick={onBack}
                                    data-testid="header-back"
                                >
                                    <ChevronLeft size={22} />
                                </button>
                            )}
                            {model.list ? (
                                <button
                                    type="button"
                                    className="sys-round"
                                    aria-label={t("container.list")}
                                    aria-pressed={model.list.active}
                                    onClick={() => onEvent({ kind: "list" })}
                                    data-testid="header-list"
                                >
                                    <PanelLeft size={19} />
                                </button>
                            ) : null}
                        </Blocked>
                        {model.titleMenu.length > 0 ? (
                            <Blocked overView={floating} className="sys-title-block">
                                <button
                                    type="button"
                                    className="sys-title"
                                    aria-haspopup="menu"
                                    aria-expanded={titleAt !== null}
                                    onClick={(event) => setTitleAt(at(event, "left"))}
                                    data-testid="header-title-button"
                                >
                                    {titleContent}
                                </button>
                            </Blocked>
                        ) : (
                            <div className="sys-title">{titleContent}</div>
                        )}
                        {actions ? <span className="sys-actions">{actions}</span> : null}
                        {capsule ? (
                            <Blocked overView={floating} className="sys-capsule" data-testid="header-capsule">
                                {model.search ? (
                                    <button
                                        type="button"
                                        aria-label={model.search.placeholder || t("container.search")}
                                        onClick={() => setSearching(true)}
                                        data-testid="header-search-button"
                                    >
                                        <Search size={18} />
                                    </button>
                                ) : null}
                                {model.menu.length > 0 ? (
                                    <button
                                        type="button"
                                        aria-label={t("container.more")}
                                        aria-haspopup="menu"
                                        aria-expanded={moreAt !== null}
                                        onClick={(event) => setMoreAt(at(event, "right"))}
                                        data-testid="header-more"
                                    >
                                        <Ellipsis size={19} />
                                    </button>
                                ) : null}
                                {minimize ? (
                                    <button type="button" aria-label={t("container.minimize")} onClick={onMinimize} data-testid="header-minimize">
                                        <Minus size={19} />
                                    </button>
                                ) : null}
                            </Blocked>
                        ) : null}
                    </>
                )}
            </div>
            {model.secondRow ? <SecondRow row={model.secondRow} kind={model.kind} hidden={secondRowHidden} overView={floating} onEvent={onEvent} /> : null}
            <Menu at={titleAt} items={titleItems} label={model.title} onClose={() => setTitleAt(null)} />
            <Menu at={moreAt} items={menuItems} label={t("container.more")} onClose={() => setMoreAt(null)} />
        </header>
    );
};
