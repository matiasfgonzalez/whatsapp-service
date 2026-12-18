import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeLidChats, mergedChatData } from '../src/services/messageStore.js';

/**
 * Base en memoria con lo justo que usa mergeLidChats: filtros por igualdad, `in`,
 * `endsWith` y la clave compuesta; borrar un chat borra en cascada como Postgres.
 */
function fakeDb(state) {
  const match = (row, where = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'businessId_waChatId') return row.businessId === v.businessId && row.waChatId === v.waChatId;
      if (v && typeof v === 'object' && 'endsWith' in v) return String(row[k]).endsWith(v.endsWith);
      if (v && typeof v === 'object' && 'in' in v) return v.in.includes(row[k]);
      return row[k] === v;
    });
  const table = (name, key = (r) => r.id) => {
    const rows = state[name];
    return {
      findMany: async ({ where } = {}) => rows.filter((r) => match(r, where)).map((r) => ({ ...r })),
      findUnique: async ({ where }) => {
        const r = rows.find((x) => match(x, where));
        return r ? { ...r } : null;
      },
      update: async ({ where, data }) => {
        const r = rows.find((x) => match(x, where));
        Object.assign(r, data);
        return { ...r };
      },
      updateMany: async ({ where, data }) => {
        const hit = rows.filter((r) => match(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      },
      deleteMany: async ({ where }) => {
        const before = rows.length;
        state[name] = rows.splice(0, rows.length, ...rows.filter((r) => !match(r, where)));
        return { count: before - rows.length };
      },
      delete: async ({ where }) => {
        const i = rows.findIndex((x) => match(x, where));
        const [gone] = rows.splice(i, 1);
        if (name === 'chats') {
          for (const child of ['messages', 'chatTags', 'chatNotes']) {
            const keep = state[child].filter((c) => c.chatId !== gone.id);
            state[child].splice(0, state[child].length, ...keep);
          }
        }
        return gone;
      },
      createMany: async ({ data, skipDuplicates }) => {
        let count = 0;
        for (const d of data) {
          if (rows.some((r) => key(r) === key(d))) {
            if (skipDuplicates) continue;
            throw new Error('duplicado');
          }
          rows.push({ ...d });
          count++;
        }
        return { count };
      },
    };
  };
  const db = {
    business: table('businesses'),
    chat: table('chats'),
    message: table('messages'),
    chatTag: table('chatTags', (r) => `${r.chatId}|${r.tagId}`),
    chatNote: table('chatNotes'),
  };
  db.$transaction = async (fn) => fn(db);
  return db;
}

const d = (s) => new Date(`2026-12-18T${s}Z`);
let seq = 0;

function scenario() {
  const businessId = `merge-${++seq}`;
  const state = {
    businesses: [{ id: 'b1', businessId, userId: 'u1' }],
    chats: [
      {
        id: 'lid', businessId: 'b1', waChatId: '111@lid', name: 'Ana (lid)', phone: null,
        unreadCount: 2, lastMessageAt: d('12:00:00'), lastMessage: 'último por lid', archived: false,
        pinnedAt: d('09:00:00'), botPausedUntil: d('20:00:00'), lastAutoReplyAt: null, lastAutoRuleId: null,
      },
      {
        id: 'pn', businessId: 'b1', waChatId: '5491100000001@c.us', name: null, phone: '5491100000001',
        unreadCount: 1, lastMessageAt: d('11:00:00'), lastMessage: 'viejo', archived: false,
        pinnedAt: null, botPausedUntil: null, lastAutoReplyAt: d('10:00:00'), lastAutoRuleId: 'r1',
      },
      { id: 'solo', businessId: 'b1', waChatId: '222@lid', name: 'Beto', phone: null, unreadCount: 0 },
    ],
    messages: [
      { id: 'm1', chatId: 'lid', waMessageId: 'false_111@lid_AAA', direction: 'in', mediaFile: 'a.jpg', mediaMime: 'image/jpeg' },
      { id: 'm2', chatId: 'lid', waMessageId: 'false_111@lid_BBB', direction: 'in', mediaFile: null },
      { id: 'm3', chatId: 'pn', waMessageId: 'false_5491100000001@c.us_AAA', direction: 'in', mediaFile: null },
    ],
    chatTags: [
      { chatId: 'lid', tagId: 't1', createdAt: d('08:00:00') },
      { chatId: 'lid', tagId: 't2', createdAt: d('08:00:00') },
      { chatId: 'pn', tagId: 't2', createdAt: d('07:00:00') },
    ],
    chatNotes: [{ id: 'n1', chatId: 'lid', userId: 'u1', body: 'pidió presupuesto' }],
  };
  const resolve = async (id) => ({ '111@lid': '5491100000001@c.us', '222@lid': '5491100000002@c.us' })[id] ?? id;
  return { businessId, state, db: fakeDb(state), resolve };
}

test('une el @lid con el chat del número sin duplicar mensajes y conserva el adjunto', async () => {
  const { businessId, state, db, resolve } = scenario();
  const result = await mergeLidChats(businessId, resolve, { db });
  assert.deepEqual(result, { merged: 1, renamed: 1 });

  assert.equal(state.chats.some((c) => c.id === 'lid'), false);
  const pnMsgs = state.messages.filter((m) => m.chatId === 'pn').map((m) => m.id).sort();
  assert.deepEqual(pnMsgs, ['m2', 'm3'], 'el repetido (AAA) se borra y el nuevo se mueve');
  assert.equal(state.messages.find((m) => m.id === 'm3').mediaFile, 'a.jpg', 'el adjunto de la copia @lid pasa al que queda');
});

test('no pierde etiquetas, notas, fijado ni pausa del bot del chat @lid', async () => {
  const { businessId, state, db, resolve } = scenario();
  await mergeLidChats(businessId, resolve, { db });

  const tags = state.chatTags.filter((t) => t.chatId === 'pn').map((t) => t.tagId).sort();
  assert.deepEqual(tags, ['t1', 't2']);
  assert.deepEqual(state.chatNotes.map((n) => n.chatId), ['pn']);
  const pn = state.chats.find((c) => c.id === 'pn');
  assert.equal(pn.name, 'Ana (lid)');
  assert.equal(pn.unreadCount, 3);
  assert.equal(pn.lastMessage, 'último por lid');
  assert.equal(pn.pinnedAt.getTime(), d('09:00:00').getTime());
  assert.equal(pn.botPausedUntil.getTime(), d('20:00:00').getTime());
  assert.equal(pn.lastAutoRuleId, 'r1');
});

test('sin chat del número, sólo corrige el id del @lid', async () => {
  const { businessId, state, db, resolve } = scenario();
  await mergeLidChats(businessId, resolve, { db });
  const solo = state.chats.find((c) => c.id === 'solo');
  assert.equal(solo.waChatId, '5491100000002@c.us');
  assert.equal(solo.phone, '5491100000002');
});

test('si no se puede traducir el @lid, no toca nada', async () => {
  const { businessId, state, db } = scenario();
  const before = JSON.stringify(state);
  const result = await mergeLidChats(businessId, async () => { throw new Error('sin red'); }, { db });
  assert.deepEqual(result, { merged: 0, renamed: 0 });
  assert.equal(JSON.stringify(state), before);
});

test('mergedChatData: archivada sólo si lo estaban las dos; gana la pausa más larga', () => {
  const a = { archived: true, unreadCount: 0, botPausedUntil: d('10:00:00'), lastAutoReplyAt: d('09:00:00'), lastAutoRuleId: 'ra' };
  const b = { archived: false, unreadCount: 0, botPausedUntil: d('11:00:00'), lastAutoReplyAt: d('08:00:00'), lastAutoRuleId: 'rb' };
  const data = mergedChatData(a, b, '1');
  assert.equal(data.archived, false);
  assert.equal(data.botPausedUntil.getTime(), d('11:00:00').getTime());
  assert.equal(data.lastAutoRuleId, 'ra', 'la regla de la respuesta automática más nueva');
  assert.equal(mergedChatData({ ...a }, { ...b, archived: true }, '1').archived, true);
  assert.equal(mergedChatData({}, {}, '1').pinnedAt, null);
});

test('mergedChatData: conserva «no leída» marcada en cualquiera de las dos', () => {
  assert.equal(mergedChatData({ markedUnread: true }, {}, '1').markedUnread, true);
  assert.equal(mergedChatData({}, { markedUnread: true }, '1').markedUnread, true);
  assert.equal(mergedChatData({}, {}, '1').markedUnread, false);
});
