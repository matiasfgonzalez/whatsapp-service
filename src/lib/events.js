import { EventEmitter } from 'events';

/**
 * Bus de eventos interno. Desacopla el manager de WhatsApp de los consumidores
 * (SSE hacia el dashboard, motor de automatizaciones, etc).
 *
 * Todos los eventos se emiten con la forma:
 *   { type, businessId, userId?, data }
 *
 * Tipos:
 *   session.status   → { status, qr? }
 *   message.new      → mensaje persistido (entrante o saliente)
 *   message.status   → { id, waMessageId, status }
 *   message.updated  → { message, chatId } mensaje modificado (p.ej. se completó la cita)
 *   chat.updated     → chat actualizado (unread, preview, etc)
 *   chat.snooze_ended → { chat: { id, name, phone } } venció una posposición: vuelve a "Esperando"
 */
class EventBus extends EventEmitter {
  publish(type, businessId, data) {
    this.emit('event', { type, businessId, data, at: Date.now() });
  }
}

const bus = new EventBus();
// Muchos clientes SSE pueden suscribirse a la vez
bus.setMaxListeners(0);

export default bus;
