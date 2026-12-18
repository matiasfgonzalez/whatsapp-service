import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  exportAuthor,
  exportDateFormatter,
  exportFilename,
  exportHeader,
  exportLine,
  exportText,
  validTimeZone,
} from '../src/services/chatExport.js';

const fmt = exportDateFormatter('America/Argentina/Buenos_Aires');
const at = new Date('2026-12-18T13:05:00Z');

test('fecha como en WhatsApp, en la zona pedida', () => {
  assert.equal(fmt(at), '18/12/2026, 10:05');
  assert.equal(exportDateFormatter('Europe/Madrid')(at), '18/12/2026, 14:05');
  assert.equal(exportDateFormatter('America/Argentina/Buenos_Aires')(new Date('2026-12-19T02:30:00Z')), '18/12/2026, 23:30');
});

test('zona horaria inválida → null', () => {
  assert.equal(validTimeZone('America/Argentina/Buenos_Aires'), 'America/Argentina/Buenos_Aires');
  assert.equal(validTimeZone('Marte/Olimpo'), null);
  assert.equal(validTimeZone(['x']), null);
  assert.equal(validTimeZone('x'.repeat(80)), null);
});

test('autor: Vos, el contacto, o el participante del grupo', () => {
  const ctx = { contactName: 'Ana', isGroup: false };
  assert.equal(exportAuthor({ direction: 'out' }, ctx), 'Vos');
  assert.equal(exportAuthor({ direction: 'in' }, ctx), 'Ana');
  const g = { contactName: 'Proveedores', isGroup: true };
  assert.equal(exportAuthor({ direction: 'in', authorName: 'Lucía' }, g), 'Lucía');
  assert.equal(exportAuthor({ direction: 'in', authorPhone: '5491150093321' }, g), '+5491150093321');
  assert.equal(exportAuthor({ direction: 'in', author: '5491150093321@c.us' }, g), '+5491150093321');
  assert.equal(exportAuthor({ direction: 'in' }, g), 'Participante');
});

test('texto: adjuntos con su descripción, editados y eliminados', () => {
  assert.equal(exportText({ type: 'chat', body: 'hola' }), 'hola');
  assert.equal(exportText({ type: 'image', body: 'mirá' }), '[Foto] mirá');
  assert.equal(exportText({ type: 'ptt', body: '' }), '[Nota de voz]');
  assert.equal(exportText({ type: 'document', body: '', mediaName: 'factura.pdf' }), '[Documento: factura.pdf]');
  assert.equal(exportText({ type: 'vcard', body: 'BEGIN:VCARD\nFN:Juan Pérez\nEND:VCARD' }), '[Contacto: Juan Pérez]');
  assert.equal(exportText({ type: 'chat', body: 'nuevo', editedAt: at }), 'nuevo (editado)');
  assert.equal(exportText({ type: 'chat', body: 'secreto', revokedAt: at }), 'Se eliminó este mensaje');
  assert.equal(exportText({ type: 'poll_creation', body: '' }), '[Mensaje no compatible]');
});

test('línea completa', () => {
  const ctx = { formatDate: fmt, contactName: 'Ana', isGroup: false };
  assert.equal(exportLine({ timestamp: at, direction: 'in', type: 'chat', body: 'hola' }, ctx), '18/12/2026, 10:05 - Ana: hola');
});

test('encabezado y nombre de archivo seguro', () => {
  const h = exportHeader({ contactName: 'Ana', phone: '5491145102200', lineName: 'Ventas' }, fmt, at);
  assert.match(h, /^Conversación con Ana \(\+5491145102200\)\nLínea: Ventas\nExportada el 18\/12\/2026, 10:05/);
  assert.match(exportHeader({ contactName: '+549', phone: '549', lineName: 'L' }, fmt, at), /^Conversación con \+549\n/);
  assert.equal(exportFilename('Ana / Pérez: "VIP"'), 'Chat con Ana Pérez VIP.txt');
  assert.equal(exportFilename('\u0000'), 'Chat con contacto.txt');
});
