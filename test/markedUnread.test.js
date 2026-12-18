import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markedUnreadData } from '../src/services/messageStore.js';

test('markedUnreadData: deja al menos 1 sin leer y conserva los que había', () => {
  assert.deepEqual(markedUnreadData({ unreadCount: 0 }), { unreadCount: 1, markedUnread: true, snoozedUntil: null });
  assert.deepEqual(markedUnreadData({ unreadCount: 4 }), { unreadCount: 4, markedUnread: true, snoozedUntil: null });
  assert.deepEqual(markedUnreadData({}), { unreadCount: 1, markedUnread: true, snoozedUntil: null });
});
