'use client';

/**
 * Leaving Islestone for Slack's install or sign-in page (sub-phase 5.4a): a
 * top-level navigation to the URL the server answered, so the CSP is
 * unchanged (no script, frame or fetch reaches Slack from the browser). Its
 * own module so a rendered test can observe it.
 */
export function leaveForSlack(url: string): void {
    window.location.assign(url);
}
