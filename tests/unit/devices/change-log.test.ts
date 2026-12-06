/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * Change lines name where a change came from. A push event that names the
 * states it describes accounts for readings of those states. One that names
 * none accounts for the first change a read finds soon after it, because the
 * stream only says that a device changed and the read is what finds the new
 * state.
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
  it('credits a push that does not name its states with one change only', () => {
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
  it('credits an event that names two states with both, and its delivery time with the first', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(820, ['Open', 'Closed'])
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

  it('counts the window for every state from the event, not from the change before', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(820, ['Open', 'Closed'])
    jest.advanceTimersByTime(PUSH_CONFIRM_WINDOW_MS - 1)
    changes.report('Zone One', 'Open')
    jest.advanceTimersByTime(2)
    changes.report('Zone One', 'Closed')

    expect(messagesAt(log, 'info')).toEqual([
      'Zone One: Open (Alarm.com | Delivery: 820ms)',
      'Zone One: Closed (Plugin poll)',
    ])
  })

  // A push for a door that already shows open changed nothing, so it has nothing to label later.
  it('credits nothing to an event whose state was already showing', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Open')

    changes.notePush(820, ['Open'])
    changes.report('Zone One', 'Open')
    jest.advanceTimersByTime(1_000)
    changes.report('Zone One', 'Closed')

    expect(messagesAt(log, 'info')).toEqual(['Zone One: Closed (Plugin poll)'])
    expect(messagesAt(log, 'debug')).toEqual([
      'Zone One: Open (Plugin poll)',
      'Zone One: Open (Alarm.com | Delivery: 820ms)',
    ])
  })

  // The delivery time goes on the event's first change line, even when that is not its first state.
  it('credits the close of an open-and-closed event, with the delivery time, when the door already showed open', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Open')

    changes.notePush(820, ['Open', 'Closed'])
    changes.report('Zone One', 'Open')
    jest.advanceTimersByTime(1_000)
    changes.report('Zone One', 'Closed')
    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'info')).toEqual([
      'Zone One: Closed (Alarm.com | Delivery: 820ms)',
      'Zone One: Open (Plugin poll)',
    ])
  })

  it('credits nothing more to an event whose state was the first reading ever', () => {
    const changes = createChangeLogger(log)

    changes.notePush(820, ['Open'])
    changes.report('Zone One', 'Open')
    changes.report('Zone One', 'Closed')

    expect(messagesAt(log, 'info')).toEqual(['Zone One: Closed (Plugin poll)'])
  })

  // Alarm.com's wording can change while the tile stays the same.
  it('matches the states an event names against what the tile shows, not the wording', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(820, ['Open'])
    changes.report('Zone One', 'ACTIVE', 'Open')

    expect(messagesAt(log, 'info')).toEqual(['Zone One: ACTIVE (Alarm.com | Delivery: 820ms)'])
  })

  // The tile did not change, so there is nothing to log at info.
  it('logs no change line when only the wording changes', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Open')

    changes.report('Zone One', 'ACTIVE', 'Open')

    expect(messagesAt(log, 'info')).toEqual([])
    expect(messagesAt(log, 'debug')).toEqual([
      'Zone One: Open (Plugin poll)',
      'Zone One: ACTIVE (Plugin poll)',
    ])
  })

  it('keeps an event through a reading that only rewords the state already showing', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(820, ['Open', 'Closed'])
    changes.report('Zone One', 'Open')
    changes.report('Zone One', 'ACTIVE', 'Open')
    changes.report('Zone One', 'Closed')

    expect(messagesAt(log, 'info')).toEqual([
      'Zone One: Open (Alarm.com | Delivery: 820ms)',
      'Zone One: Closed (Alarm.com)',
    ])
  })

  // A frame that names no states does not take over the close an open-and-closed event still owes.
  it('keeps an earlier event\'s states through a later event that names none', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(500, ['Open', 'Closed'])
    changes.report('Zone One', 'Open')
    jest.advanceTimersByTime(1_000)
    changes.notePush(300)
    jest.advanceTimersByTime(9_000)
    changes.report('Zone One', 'Closed')
    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'info')).toEqual([
      'Zone One: Open (Alarm.com | Delivery: 500ms)',
      'Zone One: Closed (Alarm.com)',
      'Zone One: Open (Plugin poll)',
    ])
  })

  it('credits a later event that names no states with a change the earlier event did not name', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(500, ['Open', 'Closed'])
    changes.report('Zone One', 'Open')
    changes.notePush(300)
    changes.report('Zone One', 'Tampered')
    changes.report('Zone One', 'Closed')

    expect(messagesAt(log, 'info')).toEqual([
      'Zone One: Open (Alarm.com | Delivery: 500ms)',
      'Zone One: Tampered (Alarm.com | Delivery: 300ms)',
      'Zone One: Closed (Plugin poll)',
    ])
  })

  // The newer event says where the device is now.
  it('replaces an earlier event that named no states with a later one that names them', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(300)
    changes.notePush(500, ['Closed'])
    changes.report('Zone One', 'Closed')
    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'info')).toEqual(['Zone One: Open (Plugin poll)'])
  })

  it('counts the window for each of two events from its own arrival', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(500, ['Open', 'Closed'])
    changes.report('Zone One', 'Open')
    jest.advanceTimersByTime(30_000)
    changes.notePush(300)
    // The first event is past its window and the second is not.
    jest.advanceTimersByTime(PUSH_CONFIRM_WINDOW_MS - 30_000 + 1)
    changes.report('Zone One', 'Closed')

    expect(messagesAt(log, 'info')).toEqual([
      'Zone One: Open (Alarm.com | Delivery: 500ms)',
      'Zone One: Closed (Alarm.com | Delivery: 300ms)',
    ])
  })

  // The first reading after the event can already show where the event ended.
  it('credits nothing more once the event\'s last state is showing', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(820, ['Open', 'Closed'])
    changes.report('Zone One', 'Closed')
    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'info')).toEqual(['Zone One: Open (Plugin poll)'])
  })

  // A sensor whose state could not be shown at the event goes straight to the read.
  it('credits a change to a later state the event named, and nothing after it', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Open')

    changes.notePush(820, ['Open', 'Closed'])
    changes.report('Zone One', 'Closed')
    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'info')).toEqual([
      'Zone One: Closed (Alarm.com | Delivery: 820ms)',
      'Zone One: Open (Plugin poll)',
    ])
  })

  // A change the event did not describe was not pushed, and the event cannot speak for what follows it.
  it('ends the credit at a change to a state the event did not name', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Open')

    changes.notePush(820, ['Open'])
    changes.report('Zone One', 'Closed')
    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'info')).toEqual([
      'Zone One: Closed (Plugin poll)',
      'Zone One: Open (Plugin poll)',
    ])
  })

  // A read that the API has not caught up on yet says nothing about the event.
  it('keeps the credit through a reading that is not a change and not a state the event named', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(820, ['Open'])
    changes.report('Zone One', 'Closed')
    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'info')).toEqual(['Zone One: Open (Alarm.com | Delivery: 820ms)'])
    expect(messagesAt(log, 'debug')).toEqual([
      'Zone One: Closed (Plugin poll)',
      'Zone One: Closed (Plugin poll)',
    ])
  })

  it('goes back to the poll once an event that names its states is older than the window', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(820, ['Open'])
    jest.advanceTimersByTime(PUSH_CONFIRM_WINDOW_MS + 1)
    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'info')).toEqual(['Zone One: Open (Plugin poll)'])
  })

  // The stream said only that the device changed, so a reading with no change leaves it waiting.
  it('keeps the credit of an event that does not name its states until a change', () => {
    const changes = createChangeLogger(log)
    changes.report('Zone One', 'Closed')

    changes.notePush(820)
    changes.report('Zone One', 'Closed')
    changes.report('Zone One', 'Open')

    expect(messagesAt(log, 'info')).toEqual(['Zone One: Open (Alarm.com | Delivery: 820ms)'])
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
