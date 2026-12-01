/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Decides which Alarm.com conditions are worth a PagerDuty page.
 *
 * The store writer is the copied module. This file only chooses when a signal
 * is active. It does not read the store: the four names are fixed, so there
 * is no stale row to look up.
 */

import {
  AuthenticationError,
  CredentialsRejectedError,
  LoginFormError,
  OperationAbortedError,
  SystemUnavailableError,
  TwoFactorRequiredError,
} from './errors'
import { PagerDutySignals } from './pagerduty-signals'
import type { PagerDutySignalsOptions, SignalState } from './pagerduty-signals'

/** Logged once, in this order, when the setting is on. */
export const PAGERDUTY_STARTUP_LOG =
  'homebridge-pagerduty support is enabled (alarm-active, smoke-active, auth-failed, cloud-offline)'

export const SIGNAL_ALARM_ACTIVE = 'alarm-active'
export const SIGNAL_SMOKE_ACTIVE = 'smoke-active'
export const SIGNAL_AUTH_FAILED = 'auth-failed'
export const SIGNAL_CLOUD_OFFLINE = 'cloud-offline'

/**
 * How long a device read must keep failing before `cloud-offline` turns on.
 *
 * homebridge-pagerduty pages on the write, with no delay of its own. A single
 * poll failure is not an outage.
 */
export const CLOUD_OFFLINE_GRACE_MS = 5 * 60 * 1000

export const ALARM_ACTIVE_SUMMARY = 'The security system is in alarm.'
export const SMOKE_ACTIVE_SUMMARY = 'A smoke detector is active.'
export const AUTH_REJECTED_SUMMARY =
  'Alarm.com rejected the sign-in. This plugin has stopped until the username, password, or two-factor cookie is corrected in Homebridge.'
export const AUTH_LOGIN_FORM_SUMMARY =
  "Alarm.com's sign-in page could not be read. This plugin keeps trying. If this continues, it needs an update."
export const AUTH_NO_SESSION_SUMMARY =
  'Alarm.com answered the sign-in without the cookie this plugin needs. This plugin keeps trying.'
export const CLOUD_OFFLINE_SUMMARY =
  'Homebridge has not reached Alarm.com for 5 minutes. Panel state in HomeKit may be stale.'

/**
 * Why sign-in failed. The summary depends on it; the signal name does not.
 *
 * Only `rejected` stops sign-in for good. The other two are retried.
 */
export type SignInFailure = 'rejected' | 'login-form' | 'no-session'

const AUTH_SUMMARIES: Readonly<Record<SignInFailure, string>> = {
  'rejected': AUTH_REJECTED_SUMMARY,
  'login-form': AUTH_LOGIN_FORM_SUMMARY,
  'no-session': AUTH_NO_SESSION_SUMMARY,
}

/** What a caught error means for the two account signals, if anything. */
export type SignalFailure = SignInFailure | 'unreachable'

/** The panel and smoke conditions, taken from devices this plugin is publishing. */
export interface DeviceSignalState {
  alarmActive: boolean
  smokeActive: boolean
}

/** The subset of {@link PagerDutySignals} this class uses. */
export interface SignalWriter {
  write(signal: string, state: SignalState): void
  close(): void
}

/**
 * Classify a failure for the signal store.
 *
 * `undefined` means the failure says nothing about reaching Alarm.com:
 * shutdown cancelled the work, or Alarm.com answered with an incomplete
 * account. A rejected sign-in, an unreadable sign-in page and a sign-in
 * without a session all raise `auth-failed`. Everything else is one more
 * moment without a device read.
 */
export function signalFailureFrom(error: unknown): SignalFailure | undefined {
  if (error instanceof OperationAbortedError || error instanceof SystemUnavailableError) {
    return undefined
  }
  if (error instanceof LoginFormError) {
    return 'login-form'
  }
  if (error instanceof CredentialsRejectedError || error instanceof TwoFactorRequiredError) {
    return 'rejected'
  }
  if (error instanceof AuthenticationError) {
    return 'no-session'
  }
  return 'unreachable'
}

/**
 * Whether a house-level signal is active after a read.
 *
 * A positive reading is enough to page. A clear is written only when every
 * requested device came back, so a missing detail cannot resolve an open page.
 */
export function observedSignal(sawActive: boolean, isComplete: boolean): boolean | undefined {
  if (sawActive) {
    return true
  }
  if (isComplete) {
    return false
  }
  return undefined
}

/**
 * Tracks this plugin's four PagerDuty signals.
 *
 * Alarm and smoke are written only from a finished device read. Account
 * signals are written from sign-in and from reachability. Shutdown closes
 * the writer and leaves every row as it was.
 */
export class AlarmComSignals {
  readonly #writer: SignalWriter
  readonly #graceMs: number
  #offlineTimer: ReturnType<typeof setTimeout> | null = null
  #isCloudOfflineConfirmed = false
  #isAuthRejected = false
  /** Why `auth-failed` is on, so a later sign-in can clear the kinds that are retried. */
  #authFailure: SignInFailure | null = null
  #hasStarted = false
  #isClosed = false

  constructor(writer: SignalWriter, graceMs = CLOUD_OFFLINE_GRACE_MS) {
    this.#writer = writer
    this.#graceMs = graceMs
  }

  /**
   * Start the offline grace.
   *
   * Does not write. Call once, before the first request, so an outage that is
   * already under way at launch still pages.
   */
  start(): void {
    if (this.#isClosed || this.#hasStarted) {
      return
    }
    this.#hasStarted = true
    if (!this.#isAuthRejected) {
      this.#armOfflineGrace()
    }
  }

  /**
   * A device read succeeded.
   *
   * Clears the offline grace. A successful read means the sign-in worked, so
   * `auth-failed` clears as well.
   */
  noteReached(): void {
    if (this.#isClosed) {
      return
    }
    this.#isAuthRejected = false
    this.#authFailure = null
    this.#isCloudOfflineConfirmed = false
    this.#clearOfflineTimer()
    this.#writeAuth(false, 'rejected')
    this.#writeCloud()
  }

  /**
   * A sign-in succeeded.
   *
   * Clears an `auth-failed` that was being retried, so a later outage can
   * raise `cloud-offline` instead of leaving the page blaming sign-in. A
   * rejection is left alone: Alarm.com can accept the sign-in and then refuse
   * the two-factor cookie on every request, and clearing it here would close
   * and reopen the page on every attempt.
   */
  noteSignedIn(): void {
    if (this.#isClosed || this.#authFailure === null || this.#authFailure === 'rejected') {
      return
    }
    const failure = this.#authFailure
    this.#isAuthRejected = false
    this.#authFailure = null
    this.#writeAuth(false, failure)
  }

  /**
   * Alarm.com did not answer, and the failure will be retried.
   *
   * The grace runs from the first report. Later failures do not push it out.
   * It stays disarmed while `auth-failed` is on, so one cause sends one page.
   */
  noteUnreachable(): void {
    if (this.#isClosed || this.#isAuthRejected) {
      return
    }
    this.#armOfflineGrace()
  }

  /**
   * Sign-in failed in a way that may need a person.
   *
   * A refused password or two-factor cookie stops sign-in for good. A sign-in
   * page without its form, or a sign-in without the API cookie, is retried, and
   * the first successful read clears the signal (see {@link noteReached}).
   *
   * Alarm.com answered, so `cloud-offline` clears. Alarm and smoke are left
   * untouched: this call does not know whether the panel is in alarm.
   */
  noteSignInFailed(failure: SignInFailure): void {
    if (this.#isClosed) {
      return
    }
    this.#isAuthRejected = true
    this.#authFailure = failure
    this.#isCloudOfflineConfirmed = false
    this.#clearOfflineTimer()
    this.#writeAuth(true, failure)
    this.#writeCloud()
  }

  /**
   * Write the panel and smoke signals from a completed device read.
   *
   * Call this only after the read has finished. Writing a clear part way
   * through would resolve an open alarm and open it again a moment later.
   */
  noteDevices(state: Partial<DeviceSignalState>): void {
    if (this.#isClosed) {
      return
    }
    if (state.alarmActive !== undefined) {
      this.#writer.write(SIGNAL_ALARM_ACTIVE, {
        active: state.alarmActive,
        severity: 'critical',
        summary: ALARM_ACTIVE_SUMMARY,
      })
    }
    if (state.smokeActive !== undefined) {
      this.#writer.write(SIGNAL_SMOKE_ACTIVE, {
        active: state.smokeActive,
        severity: 'critical',
        summary: SMOKE_ACTIVE_SUMMARY,
      })
    }
  }

  /** Close the store and stop the grace timer. Does not clear any signal. */
  close(): void {
    if (this.#isClosed) {
      return
    }
    this.#isClosed = true
    this.#clearOfflineTimer()
    this.#writer.close()
  }

  #armOfflineGrace(): void {
    if (this.#offlineTimer !== null || this.#isCloudOfflineConfirmed) {
      return
    }
    this.#offlineTimer = setTimeout(() => {
      this.#offlineTimer = null
      if (this.#isClosed) {
        return
      }
      this.#isCloudOfflineConfirmed = true
      this.#writeCloud()
    }, this.#graceMs)
    this.#offlineTimer.unref?.()
  }

  #clearOfflineTimer(): void {
    if (this.#offlineTimer !== null) {
      clearTimeout(this.#offlineTimer)
      this.#offlineTimer = null
    }
  }

  #writeAuth(active: boolean, failure: SignInFailure): void {
    this.#writer.write(SIGNAL_AUTH_FAILED, {
      active,
      severity: 'error',
      summary: AUTH_SUMMARIES[failure],
    })
  }

  #writeCloud(): void {
    this.#writer.write(SIGNAL_CLOUD_OFFLINE, {
      active: this.#isCloudOfflineConfirmed && !this.#isAuthRejected,
      severity: 'error',
      summary: CLOUD_OFFLINE_SUMMARY,
    })
  }
}

/** Build the signals for this plugin, backed by the homebridge-pagerduty store. */
export function createAlarmComSignals(options: PagerDutySignalsOptions): AlarmComSignals {
  return new AlarmComSignals(new PagerDutySignals(options))
}
