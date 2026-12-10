/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Owns the lifetime of the Alarm.com session.
 *
 * Everything here exists to minimise how often the plugin logs in. Signing in
 * is the single request Alarm.com polices hardest, and a lockout costs the user
 * their alarm system's app access, not merely this integration. So a session is
 * held as long as it works, refreshed with a cheap keep-alive rather than a new
 * login, and re-established no more often than a hard floor allows.
 *
 * `authIntervalMinutes` therefore means "how long a session may go unverified
 * before a fresh login", not "how long before the session is thrown away". The
 * keep-alive is what does the verifying; without it counting, the keep-alive
 * would have no effect on login frequency at all, which is the entire reason it
 * exists.
 *
 * It is not the gap between sign-ins. That is the fixed floor below, so a
 * session Alarm.com drops soon after a sign-in is replaced within minutes
 * rather than leaving the plugin unable to read or arm for up to a day.
 */
import { TwoFactorRequiredError } from '../errors';
import type { Logger } from '../utils/logger';
import { type Credentials, type Session } from './auth';
export interface SessionManagerOptions {
    credentials: Credentials;
    /** How long a session may go unverified before a fresh login, in minutes. */
    authIntervalMinutes: number;
    log: Logger;
    /** Called after a successful sign-in, for diagnostics. */
    onSessionEstablished?: () => void;
    /** Cancels in-flight authentication when the platform shuts down. */
    signal?: AbortSignal;
}
/** How {@link SessionManager.touch} reads the keep-alive's answer. */
export interface TouchOptions {
    /**
     * Read a 403 from the keep-alive as "the session is gone".
     *
     * Set by a read that was itself refused with a 403. On its own, a 403 from
     * the keep-alive says nothing about the session. When a read and the
     * keep-alive are both refused, the plugin has seen the session stay refused
     * until it was replaced, and the first request on the new one succeed.
     * Keeping it meant every read failed until the session aged past
     * `authIntervalMinutes`. While the login floor forbids a sign-in, the
     * session is kept all the same.
     */
    shouldTreatRefusalAsGone?: boolean;
}
/** Establishes, reuses, and refreshes the Alarm.com session. */
export declare class SessionManager {
    #private;
    constructor(options: SessionManagerOptions);
    /**
     * Return a usable session, logging in only if necessary.
     *
     * Concurrent callers during a login all await the same attempt rather than
     * each starting their own, which would be both wasteful and the exact
     * pattern that trips abuse detection.
     */
    getSession(): Promise<Session>;
    /**
     * Stop signing in for good after an API request was refused for two-factor.
     *
     * With a trust cookie Alarm.com does not honour, the sign-in itself can
     * succeed while every route past `identities` answers 409 (see
     * docs/PROTOCOL.md). Signing in again with the same cookie cannot fix that,
     * and every attempt counts against the account.
     */
    stopSigningIn(error: TwoFactorRequiredError): void;
    /**
     * Refresh the session without a full login.
     *
     * A success re-stamps the freshness clock, which is the whole point: without
     * that, the next login lands on the auth interval regardless of how healthy
     * the session is, and the keep-alive spends a request every few minutes
     * without ever preventing the operation it exists to prevent.
     *
     * @param options How to read the answer. A 403 is inconclusive unless
     *   {@link TouchOptions.shouldTreatRefusalAsGone} is set.
     * @returns Whether a live session is still held afterwards.
     */
    touch(options?: TouchOptions): Promise<boolean>;
    /**
     * Discard the session so the next call re-authenticates.
     *
     * @param failed The session a request was refused with. When a newer one has
     *   already replaced it, nothing is discarded: that request simply set out
     *   before the re-login, and the same rule protects {@link touch}.
     */
    invalidate(failed?: Session): void;
    /** Whether this is the session currently held. */
    isCurrent(session: Session): boolean;
    /** Whether a session is currently held. Does not trigger a login. */
    get hasSession(): boolean;
}
//# sourceMappingURL=session-manager.d.ts.map