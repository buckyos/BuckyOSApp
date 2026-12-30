// The phone's one title row (buckyos proposals/mobile-app-frame §3): drawn by the client over an app's
// content view, a tab's view or one of its own pages, from the shared model (`@buckyos/desktop-shared/appframe`).
//   ( avatar | back · list? )      title ▾ / subtitle      ( search? · more · minimize )   + second row
// The title opens the page's title menu, or only tells the page when it pulls down a panel of its own; an address
// row may end with a button of the page's.
// The left buttons share one capsule when there are two, the right ones always do; the title is centred.
// `immersive` floats its controls (glass) over the content, which starts at the top of the screen; the
// parts that take touches are kept from the content view below (`useBlock`), and over a content view on
// iOS their glass is drawn natively under this page (`useGlass`), and the fade under the glass (`useFade`).
// `standard` is one opaque block.
import React from "react";
import { ChevronDown, ChevronLeft, ChevronRight, CircleMinus, Ellipsis, Globe, Lock, Menu as MenuIcon, PanelLeft, Search, X } from "lucide-react";
import type { HeaderAction, HeaderEvent, HeaderSecondRow } from "buckyos/app-frame";
import type { HeaderMenuEntry, HeaderModel } from "@buckyos/desktop-shared/appframe/header";
import { Avatar } from "../../components/ui/Avatar";
import { Menu, type MenuItem } from "../../components/ui/Menu";
import { Dot } from "../../components/ui/States";
import { useI18n } from "../../i18n";
import { overlays } from "../content/mobileViews";
import { useBack, useBlock, useFade, useGlass } from "../content/useOverlay";
import { isIosShell } from "../../utils/platform";
import { useAccountAvatar } from "../zone/accountAvatar";
import { hasHeaderIcon, headerIcon } from "./headerIcons";
import { systemDrawer, useSystemDrawer } from "./drawer";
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

/** Keeps the touches of a part of the row from the view below; `glass` names a part whose glass is drawn
 * natively while it floats over a view on iOS. */
function Blocked({
    overView,
    glass,
    className,
    children,
    as: As = "div",
    ...rest
}: {
    overView: boolean;
    glass?: string;
    className?: string;
    children: React.ReactNode;
    as?: "div" | "span" | "button";
} & React.HTMLAttributes<HTMLElement> & { type?: "button" }) {
    const ref = React.useRef<HTMLElement | null>(null);
    useBlock(ref as React.RefObject<Element | null>, overView);
    useGlass(ref as React.RefObject<Element | null>, glass ?? "", overView && glass !== undefined);
    return (
        <As ref={ref as React.Ref<HTMLDivElement & HTMLButtonElement>} className={className} {...rest}>
            {children}
        </As>
    );
}

export const HeaderAvatar: React.FC<{ onClick?: () => void; paired: boolean }> = ({ onClick, paired }) => {
    const { t } = useI18n();
    const account = useAccountAvatar();
    const open = useSystemDrawer();
    return (
        <button
            type="button"
            className="sys-avatar"
            aria-label={t("container.drawer")}
            aria-expanded={open}
            onClick={onClick ?? (() => systemDrawer.open())}
            data-testid="header-avatar"
        >
            <Avatar src={account.src} name={account.name} id={account.id} size={paired ? 32 : 38} />
            {!paired && !open && <MenuIcon size={18} strokeWidth={2.25} aria-hidden="true" />}
        </button>
    );
};

function HeaderSearch({
    placeholder,
    initial,
    onChange,
    onClose,
    overView,
}: {
    placeholder: string;
    initial: string;
    onChange: (value: string) => void;
    onClose: () => void;
    overView: boolean;
}) {
    const { t } = useI18n();
    const [value, setValue] = React.useState(initial);
    const cancelRef = React.useRef<HTMLButtonElement | null>(null);
    const fieldRef = React.useRef<HTMLLabelElement | null>(null);
    useGlass(cancelRef, "search-cancel", overView);
    useGlass(fieldRef, "search-field", overView);
    const close = () => {
        if (value) onChange("");
        onClose();
    };
    useBack(true, close);
    return (
        <div className="sys-searching" data-testid="header-search">
            <button ref={cancelRef} type="button" className="sys-pill sys-glass sys-cancel" onClick={close}>
                {t("container.cancel")}
            </button>
            <label ref={fieldRef} className="sys-pill sys-glass sys-search-field">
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
    useGlass(ref, "second", overView && !away);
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
            className="sys-second sys-glass"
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
                    {row.action ? <AddressAction action={row.action} onEvent={onEvent} /> : null}
                    {row.loading ? <span className="sys-progress" aria-hidden="true" /> : null}
                </form>
            )}
        </div>
    );
}

/** The page's button at the end of the address row: its icon alone when the client has it, else its label. */
function AddressAction({ action, onEvent }: { action: HeaderAction; onEvent: (event: HeaderEvent) => void }) {
    const icon = hasHeaderIcon(action.icon);
    return (
        <button
            type="button"
            className="sys-address-action"
            data-icon={icon || undefined}
            aria-label={icon ? action.label : undefined}
            onClick={() => onEvent({ kind: "address_action", id: action.id })}
            data-testid="header-address-action"
        >
            {icon ? headerIcon(action.icon, 19) : <span>{action.label}</span>}
        </button>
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
    // Another page (another title) starts with its own row, not with the search the last one left open.
    const [searchTitle, setSearchTitle] = React.useState(model.title);
    if (searchTitle !== model.title) {
        setSearchTitle(model.title);
        setSearching(false);
    }
    const [titleAt, setTitleAt] = React.useState<{ x: number; y: number } | null>(null);
    const [moreAt, setMoreAt] = React.useState<{ x: number; y: number } | null>(null);
    const headerRef = React.useRef<HTMLElement | null>(null);
    const fadeRef = React.useRef<HTMLDivElement | null>(null);
    const floating = model.kind === "immersive" && overView;
    useFade(fadeRef, floating && scrolled);
    const searchOpen = searching && model.search !== null;
    const minimize = model.minimize && onMinimize;
    const capsuleCount = (model.search !== null ? 1 : 0) + (model.menu.length > 0 ? 1 : 0) + (minimize ? 1 : 0);
    const capsule = !searchOpen && capsuleCount > 0;
    const subtitle = [model.zone?.name, model.subtitle].filter(Boolean).join(" · ");
    const { titlePanel } = model;
    const titleOpens = model.titleMenu.length > 0 || titlePanel !== null;

    React.useLayoutEffect(() => {
        const header = headerRef.current;
        if (!header || !onHeight) return;
        // A row not laid out yet (0) is not a height: the page keeps what it was last told.
        const report = () => {
            const bottom = Math.round(header.getBoundingClientRect().bottom);
            if (bottom > 0) onHeight(bottom);
        };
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
                {titleOpens ? <ChevronDown size={16} aria-hidden="true" data-open={titlePanel?.open || undefined} /> : null}
            </span>
            {subtitle ? (
                <span className="sys-subtitle" data-testid="header-subtitle">
                    {model.zone ? <Dot color={model.zone.color ?? "var(--zone-mark)"} /> : null}
                    <span>{subtitle}</span>
                </span>
            ) : null}
        </>
    );

    const leadCount = model.list ? 2 : 1;
    const title = model.title.trim();
    const titleBody = title || subtitle ? titleContent : null;
    return (
        <header
            ref={headerRef}
            className="sys-header"
            data-kind={model.kind}
            data-native-glass={(floating && isIosShell()) || undefined}
            data-testid={testId}
        >
            {model.kind === "immersive" ? <div ref={fadeRef} className="sys-fade" data-show={scrolled || undefined} aria-hidden="true" /> : null}
            <div className="sys-row" data-avatar={model.lead === "avatar" && !model.list || undefined}>
                {searchOpen && model.search ? (
                    <Blocked overView={floating} className="sys-search-wrap">
                        <HeaderSearch
                            placeholder={model.search.placeholder}
                            initial={model.search.value}
                            onChange={(value) => onEvent({ kind: "search", value })}
                            onClose={() => setSearching(false)}
                            overView={floating}
                        />
                    </Blocked>
                ) : (
                    <>
                        <span className="sys-side" data-side="start">
                            <Blocked overView={floating} glass="lead" as="span" className="sys-group sys-glass" data-count={leadCount} data-testid="header-lead">
                                {model.lead === "avatar" ? (
                                    <HeaderAvatar paired={leadCount > 1} />
                                ) : (
                                    <button
                                        type="button"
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
                                        aria-label={t("container.list")}
                                        aria-pressed={model.list.active}
                                        onClick={() => onEvent({ kind: "list" })}
                                        data-testid="header-list"
                                    >
                                        <PanelLeft size={19} />
                                    </button>
                                ) : null}
                            </Blocked>
                        </span>
                        {titleBody && titleOpens ? (
                            <Blocked
                                overView={floating}
                                glass="title"
                                as="button"
                                type="button"
                                className="sys-title sys-glass"
                                aria-haspopup={titlePanel ? undefined : "menu"}
                                aria-expanded={titlePanel ? titlePanel.open : titleAt !== null}
                                data-panel={titlePanel ? (titlePanel.open ? "open" : "closed") : undefined}
                                onClick={(event) => (titlePanel ? onEvent({ kind: "title" }) : setTitleAt(at(event, "left")))}
                                data-testid="header-title-button"
                            >
                                {titleBody}
                            </Blocked>
                        ) : titleBody ? (
                            <Blocked overView={floating} glass="title" className="sys-title sys-glass" data-testid="header-title-block">
                                {titleBody}
                            </Blocked>
                        ) : null}
                        <span className="sys-side" data-side="end">
                            {actions ? <span className="sys-actions">{actions}</span> : null}
                            {capsule ? (
                                <Blocked overView={floating} glass="capsule" className="sys-group sys-glass" data-count={capsuleCount} data-testid="header-capsule">
                                    {model.search ? (
                                        <button
                                            type="button"
                                            aria-label={model.search.placeholder || t("container.search")}
                                            onClick={() => setSearching(true)}
                                            data-testid="header-search-button"
                                        >
                                            <Search size={19} />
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
                                            <Ellipsis size={20} />
                                        </button>
                                    ) : null}
                                    {minimize ? (
                                        <button type="button" aria-label={t("container.minimize")} onClick={onMinimize} data-testid="header-minimize">
                                            <CircleMinus size={18} />
                                        </button>
                                    ) : null}
                                </Blocked>
                            ) : null}
                        </span>
                    </>
                )}
            </div>
            {model.secondRow ? <SecondRow row={model.secondRow} kind={model.kind} hidden={secondRowHidden} overView={floating} onEvent={onEvent} /> : null}
            <Menu at={titleAt} items={titleItems} label={model.title} onClose={() => setTitleAt(null)} />
            <Menu at={moreAt} items={menuItems} label={t("container.more")} onClose={() => setMoreAt(null)} />
        </header>
    );
};
