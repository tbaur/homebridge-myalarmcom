/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Change lines name where a change came from. The first change a read finds
 * soon after a push event speaks for the event, because the stream only says
 * that a device changed and the read is what finds the new state.
 */

import { createChangeLogger, measureDelivery } from '../../../src/devices/change-log'
import { PUSH_CONFIRM_WINDOW_MS } from '../../../src/settings'
import { createRecordingLogger, messagesAt, type RecordingLogger } from '../../helpers/logger'

describe('measureDelivery', () => {
  const SENT = '2026-07-29T02:00:56.473Z'
  const sentAt = Date.parse(SENT)

  it('measures from the event timestamp to its arrival', () => {
    expect(measureDelivery(SENT, sentAt + 820)).toBe(820)
  })

  it('keeps a delivery of exactly a minute', () => {
    expect(measureDelivery(SENT, sentAt + 60_000)).toBe(60_000)
  })

  it.each([
    ['missing', undefined, sentAt],
    ['not a string', 1_785_290_456_473, sentAt],
    ['unreadable', 'yesterday', sentAt],
    ['ahead of the clock that received it', SENT, sentAt - 1],
    ['over a minute old', SENT, sentAt + 60_001],
  ])('leaves it out when the timestamp is %s', (_label, eventDateUtc, receivedAt) => {
    expect(measureDelivery(eventDateUtc, receivedAt)).toBeNull()
  })
})

describe('createChangeLogger', () => {
  let log: RecordingLogger

  beforeEach(() => {
    jest.useFakeTimers()
    log = createRecordingLogger()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('labels a change with no push before it as the poll\'s', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'debug')).toEqual(['Zone One: Closed (Plugin poll)'])
    expect(messagesAt(log, 'info')).toEqual(['Zone One: Open (Plugin poll)'])
  })

  it('labels a change soon after a push as Alarm.com\'s, with its delivery time', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(820)
    jest.advanceTimersByTime(PUSH_CONFIRM_WINDOW_MS)
    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'info')).toEqual(['Zone One: Open (Alarm.com | Delivery: 820ms)'])
  })

  // A later change inside the window was not pushed, and the event's delivery time is not its own.
  it('credits a push with one change only', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Idle')

    changes.notePush(820)
    changes.report('Zone One', 'Activated')
    jest.advanceTimersByTime(30_000)
    changes.report('Zone One', 'Idle')

    expect(messagesAt(log, 'info')).toEqual([
      'Zone One: Activated (Alarm.com | Delivery: 820ms)',
      'Zone One: Idle (Plugin poll)',
    ])
  })

  // An open-and-closed event says the door shut again; the read that confirms it is not news from a poll.
  it('credits an event that describes two changes with both, and its delivery time with the first', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(820, 2)
    changes.report('Zone One', 'Open')
    jest.advanceTimersByTime(1_000)
    changes.report('Zone One', 'Closed')
    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'info')).toEqual([
      'Zone One: Open (Alarm.com | Delivery: 820ms)',
      'Zone One: Closed (Alarm.com)',
      'Zone One: Open (Plugin poll)',
    ])
  })

  it('counts the window for every change from the event, not from the change before', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(820, 2)
    jest.advanceTimersByTime(PUSH_CONFIRM_WINDOW_MS - 1)
    changes.report('Zone One', 'Open')
    jest.advanceTimersByTime(2)
    changes.report('Zone One', 'Closed')

    expect(messagesAt(log, 'info')).toEqual([
      'Zone One: Open (Alarm.com | Delivery: 820ms)',
      'Zone One: Closed (Plugin poll)',
    ])
  })

  it('goes back to the poll once the push is older than the window', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(820)
    jest.advanceTimersByTime(PUSH_CONFIRM_WINDOW_MS + 1)
    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'info')).toEqual(['Zone One: Open (Plugin poll)'])
  })

  it('does not log a reading already marked as reported', () => {
    const changes = createChangeLogger(log)
    changes.report('Alarm Panel', 'Disarmed')

    changes.markReported('Armed Away')
    changes.report('Alarm Panel', 'Armed Away')

    expect(messagesAt(log, 'info')).toEqual([])
  })
})
