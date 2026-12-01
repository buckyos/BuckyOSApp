export type ServiceStatus =
    | "running"
    | "stopped"
    | "error"
    | "not_activated"
    | "needs_setup"
    | "starting"
    | "stopping"
    | "refreshing"
    | "maintenance";

/**
 * How node_daemon is being run on this device. Mirrors
 * `node_control::NodeHostControlModel` collapsed to the user-facing
 * distinction the doc cares about: dev-spawned vs installed.
 */
export type DeploymentMode = "dev" | "installed" | "unknown";

export interface TrayLabels {
    tooltip: string;
    status_running: string;
    status_stopped: string;
    status_error: string;
    status_not_activated: string;
    status_needs_setup: string;
    status_starting: string;
    status_stopping: string;
    status_refreshing: string;
    status_maintenance: string;
    deployment_dev: string;
    deployment_installed: string;
    deployment_unknown: string;
    submenu_actions: string;
    action_start: string;
    action_stop: string;
    action_restart: string;
    action_refresh: string;
    action_setup: string;
    action_permissions: string;
    action_autostart: string;
    action_open_app: string;
    action_quit: string;
    /** With `{count}`. */
    unread: string;
}

export interface TrayStateSnapshot {
    enabled: boolean;
    status: ServiceStatus;
    deployment: DeploymentMode;
    /** macOS login autostart of BuckyOS Runtime; null when not applicable. */
    autostart: boolean | null;
}

export type TrayActionId = "start" | "stop" | "restart" | "refresh" | "setup" | "permissions";
