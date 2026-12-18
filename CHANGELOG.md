# Changelog — whatsapp-service

Formato: [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/). Fechas en AAAA-MM-DD.

## [Sin publicar] — 2026-12-13

### Cambiado
- Prisma 5.22 → 7.10.1 con el driver `pg` (`@prisma/adapter-pg`). El servicio ya no carga un motor nativo: en Windows, `prisma generate` e `npm install` fallaban con el backend corriendo. Tiempos de respuesta iguales. La configuración de la CLI está en `prisma.config.js`; la URL de conexión ya no va en el esquema.
  - `npm install` genera el cliente de Prisma.
  - Las conexiones ociosas se conservan 5 minutos (por defecto, 10 s) y las cortadas se reemplazan solas. El certificado de la base se valida siempre.
- `zod` 3 → 4. Los mensajes genéricos de validación que salían en inglés ahora están en castellano y nombran el campo.
- Node mínimo 22.18 (Node 20 ya no tiene soporte). Docker y CI usan Node 24. Se quita `patch-package`, sin uso.

### Rendimiento
- Menos viajes a la base por petición. Medido con la base en São Paulo (39 ms por consulta), antes con 120 chats y después con 2.120 (109.600 mensajes), o sea con más datos: `/chats` 240 → 49 ms, `/chats/:id` 234 → 42 ms, sus mensajes 236 → 44 ms, `/stats` 214 → 84 ms, `/whatsapp/sessions` 118 → 1 ms.
  - Relaciones con JOIN en una sola consulta (`relationJoins` de Prisma) en vez de una por relación.
  - Identidad en memoria durante `AUTH_CACHE_SECONDS` (30; 0 la apaga). La firma y el vencimiento se comprueban siempre. Crear, regenerar o desactivar una API Key tiene efecto inmediato, aun con peticiones en curso. Las rutas de usuario y de API Keys leen siempre de la base.
  - El “último uso” de la API Key se escribe como mucho una vez por minuto, y el perfil de Clerk se sincroniza en segundo plano.
- Búsqueda en los mensajes con índice de trigramas (`pg_trgm`, migración `message_body_search`). Con 200.000 mensajes en una línea, un texto que aparece poco o nada bajaba de 110 a 43-51 ms (el viaje a la base son unos 40). Los textos frecuentes siguen igual (45 ms). Las búsquedas de 2 letras no usan el índice y quedan como antes.
- `GET /messages` recorría el historial completo del usuario para devolver una página. Ahora pide los últimos de cada línea por índice y los une: 162 → 45 ms con 109.600 mensajes, y ya no crece con el historial.
- Límite por usuario en producción: 1.000 → 3.000 peticiones cada 15 minutos. El panel abierto, con una línea activa, agotaba el anterior.

### Seguridad
- Docker: por un salto de línea faltante en `.dockerignore`, la carpeta `media` (adjuntos de los chats) entraba en la imagen.
- `zod` 4 y `effect` ≥ 3.22.1 resuelven dos avisos altos. Los 16 que quedan son de dependencias internas de `whatsapp-web.js`.
- Dependencias: `npm audit fix` sin cambios mayores (Clerk, express, ws, etc.); se quita `uuid`. 3 críticas → 0. (`3569321`)
- Adjuntos: solo una lista cerrada de MIME (JPEG/PNG/WebP/GIF, audio y video comunes) se sirve inline; el resto se entrega como `application/octet-stream` con `attachment`, `nosniff` y `CSP: sandbox`. Cierra XSS almacenado vía SVG recibido por WhatsApp. (`57958d9`)
- Reglas `regex`: evaluación con timeout de 50 ms en contexto `vm` y texto truncado a 1000 caracteres; se rechazan al guardar patrones con backtracking catastrófico (ReDoS). (`57958d9`)
- Rate limit en dos niveles: por IP (holgado, excluye `/health` y SSE) y por usuario autenticado. (`57958d9`)
- Avisos de configuración insegura al arrancar y conteo en `/health` (`warnings`). (`57958d9`)
- `authClerk`: token vacío o inválido → 401. (`57958d9`)

### Corregido
- Mensajes enviados que quedaban en "pendiente" aunque WhatsApp ya los había enviado. Si el ack llegaba mientras se grababa la fila, se guardaba para aplicarlo después, pero el estado inicial ya se había calculado y nadie lo aplicaba. Lo vio el responsable con dos notas de voz a un grupo donde sólo está su número. Reproducido contra la base de desarrollo, con una línea inventada y ya borrada, barriendo el momento del ack de a 10 ms: antes quedaban 4 de 29 pendientes (ack entre 170 y 200 ms de un guardado de 255 ms), ahora 0. Además, 15 s después de cada envío (`ACK_SETTLE_MS`, 0 lo apaga) se consulta a WhatsApp el estado del mensaje, por si se perdió un evento.
- Al restaurar una línea ya vinculada, el panel mostraba unos segundos un QR que no hacía falta escanear: WhatsApp Web dice "sin vincular" antes de leer la sesión guardada. Si la línea tiene perfil guardado, el QR se retiene `RESTORE_QR_HOLD_MS` (20 s por defecto; 0 lo apaga) y solo se muestra el más nuevo. Una línea nueva lo ve al instante.
- Las filas de tipo `album` (encabezado de un grupo de fotos) guardadas antes de ignorarlas salían como burbujas vacías. Los listados de mensajes dejan afuera los tipos de sistema.
- Importar historial trataba los mensajes viejos como recién llegados: inflaba los no leídos, podía mostrar como último un mensaje anterior, desarchivaba y avisaba a los webhooks. Ahora los no leídos son los de WhatsApp y nada de eso ocurre (`src/services/historyImport.js`).
- Al conectar una línea se traen los mensajes que entraron con el servicio apagado, y lo leído en el teléfono deja de figurar como pendiente (también en vivo). Si lo último fue una respuesta automática, sigue pendiente.
- Importar 100 mensajes: de unos 30 s a menos de 1 s de guardado (por lote, no uno por uno).
- Las respuestas de asistentes de IA (`rich_response`) se guardaban sin texto. El encabezado de un grupo de fotos (`album`) ya no se guarda como mensaje vacío.
- El QR no aparecía en parte de los perfiles. WhatsApp reparte a los visitantes entre dos páginas de vinculación y lo fija con una cookie; en la nueva (`/login/`) faltan módulos que usa whatsapp-web.js 1.34.8 ([#201988](https://github.com/wwebjs/whatsapp-web.js/issues/201988)), y reintentar no servía. Ahora se borra esa cookie hasta quedar en la página compatible (`src/whatsapp/webLogin.js`). Se puede quitar cuando la librería publique su arreglo.
- El QR que se muestra es el que pinta WhatsApp (formato nuevo, `https://wa.me/settings/linked_devices#2@…`); hay teléfonos que rechazan el que arma la librería ([#202000](https://github.com/wwebjs/whatsapp-web.js/issues/202000)).
- Tras un cierre brusco, Chromium reabría la pestaña anterior y quedaban dos WhatsApp bloqueándose entre sí. Se descartan las pestañas guardadas antes de abrir.
- Si una línea no logra iniciar, se reintenta sola (hasta 5 veces); antes quedaba caída. La espera de carga pasa de 30 a 120 s (`START_TIMEOUT_MS`) para discos y servidores lentos.
- El mismo mensaje recibido a la vez por varios caminos (evento en vivo, respuesta del envío, recuperación al conectar) se contaba varias veces como no leído, y podía disparar dos respuestas automáticas y dos webhooks. Ahora se guarda de a uno.
- Un mensaje enviado desde el panel podía figurar como “Desde el teléfono” hasta refrescar.
- `Dockerfile`: copiaba una carpeta `patches` inexistente y la imagen no se podía construir.
- Paginación de `GET /messages` y `GET /chats`: si dos elementos compartían fecha justo en el corte de página, uno se perdía. `nextCursor` ahora incluye el id (`<fecha ISO>_<id>`, opaco para el cliente); una fecha ISO sola sigue valiendo.
- Estado de entrega de adjuntos enviados: quedaban en “pendiente” para siempre. WhatsApp Web devuelve el mensaje antes de subir el archivo, y los acks llegaban antes de que existiera la fila, así que se perdían. Ahora un ack temprano se guarda 2 minutos y se aplica al crear el mensaje. El estado nunca retrocede si los acks llegan desordenados. Además se relee el ack real de los salientes recientes no leídos (48 h, hasta 50) al conectar la línea y cuando el contacto escribe. Se lee del almacenamiento local de WhatsApp Web, sin tráfico extra hacia WhatsApp. Detectado con una línea real: el texto quedó “leído” y la imagen enviada un minuto después siguió “pendiente”, aunque el contacto respondió. (`699e77c`)
- Adjuntos: desde el 2026-09-23 no se guardaba ninguno (fotos, notas de voz, stickers, entrantes y salientes) y al abrirlos se veía “no disponible”. `whatsapp-web.js` 1.34.7 bajaba los archivos con una función interna de WhatsApp Web que cambió. Se actualiza a 1.34.8, que usa la descarga propia de WhatsApp Web. El parche local por el renombre `_serialized` → `$1` se elimina: la 1.34.8 ya lo resuelve.
- Primer ingreso de un usuario nuevo: el panel dispara varias peticiones en paralelo y todas intentaban crear el usuario; las que perdían fallaban por `clerk_id` duplicado (P2002). Ahora usan el usuario que creó la primera. Detectado navegando el panel con el usuario de prueba.
- `express-rate-limit`: import con nombre (el export por defecto está deprecado y avisaba en cada arranque).
- Programados interrumpidos por un reinicio: si el mensaje ya figura como enviado (saliente `schedule` al mismo destino desde que se reclamó, mismo texto si no tiene variables) se marcan `sent` en vez de reenviarse; si no, vuelven a la cola.
- Migraciones al arrancar: `scripts/migrate.js` usa conexión directa (`DIRECT_URL` o la URL de Neon sin `-pooler`). Por pgbouncer el advisory lock de Prisma quedaba tomado y el siguiente arranque fallaba; si encuentra uno colgado reintenta sin lock.
- Respuestas automáticas: cola por conversación; ya no se envían respuestas dobles si el contacto manda varios mensajes seguidos. (`57958d9`)
- Respuestas automáticas y programadas no marcan el chat como leído. (`d8517ea`)
- Borrar una línea desactiva sus reglas. Las reglas de líneas borradas no se pueden editar. (`d8517ea`, `57958d9`)
- `POST /api-keys` con una clave desactivada ya no devuelve 500. (`d8517ea`)
- Conteo de no leídos por línea excluye archivados; `logout` devuelve el código correcto; `PATCH` vacíos → 400; validación de zona horaria IANA. (`d8517ea`, `57958d9`)
- Scheduler: no gasta intentos mientras la línea arranca ni durante la restauración tras un reinicio. (`d8517ea`)

### Arreglado
- Al unir una conversación `@lid` con la del número de la misma persona se perdían sus etiquetas y notas internas (se borraban en cascada con el chat `@lid`), y también si estaba fijada o con el bot en pausa. Ahora pasan a la conversación que queda: etiquetas sin repetir, notas, fijada, la pausa más larga y la regla de la última respuesta automática. Probado con una base falsa (`test/mergeLidChats.test.js`) y contra Postgres con un negocio desechable.

### Agregado
- Conversaciones fijadas: `PATCH /chats/:id { pinned }` las deja arriba de `GET /chats`, la última fijada primero (máximo 5 por usuario, `409 PIN_LIMIT`). Sólo la primera página las trae y respetan el filtro y la búsqueda; las siguientes no las repiten. Archivar desfija y fijar una archivada la devuelve a la bandeja. Es una marca del panel, no cambia nada en WhatsApp. Columna `pinned_at` (migración `20261219020000_chat_pinned`).
- `GET /chats/:id/shared?kind=media|docs|links`: fotos y videos, documentos y mensajes con enlaces de una conversación, paginados, con los totales de cada tipo. No incluye lo eliminado para todos ni expone la ruta del archivo en el servidor; `cached` indica si ya está guardado. Con la línea real (sólo lectura): 27 de 43 chats con archivos, 84 ms de mediana.
- Webhooks `message.reaction`, `message.edited` y `message.revoked`. La reacción trae la que cambió y cómo quedaron todas; la edición, el texto nuevo; la eliminación, sólo los datos para ubicar el mensaje, nunca su contenido. Probados punta a punta con un receptor local y la firma verificada.
- Mensajes editados y eliminados para todos. Una edición (del contacto o nuestra desde el teléfono) reemplaza el texto y guarda `editedAt`; una más vieja no pisa a la nueva. Un mensaje eliminado para todos guarda `revokedAt`: el contenido queda en la base, pero la API ya no lo muestra (texto, adjunto, cita y reacciones vacíos), el adjunto responde 404 `MESSAGE_REVOKED` y la búsqueda no lo encuentra. Si era el último del chat, la vista previa de la lista cambia. Llegan en vivo por `message.updated`; al conectar se revisan los que cambiaron con el servicio apagado (almacenamiento local de WhatsApp Web, sin tráfico). Columnas nuevas `edited_at` y `revoked_at` (migración `20261219010000_message_edit_revoke`).
- Reacciones con emoji: se guardan las del contacto, las de cada integrante de un grupo y las nuestras desde el teléfono (una por persona y mensaje; cambiarla la reemplaza, quitarla la borra). Llegan en vivo por `message.updated` y `GET /chats/:id/messages` las devuelve en `reactions`, con nombre y número de quien reaccionó (nunca su id interno). Al conectar se traen las que cambiaron con el servicio apagado, leyendo el almacenamiento local de WhatsApp Web (no genera tráfico). Tabla nueva `message_reactions` (migración `20261219000000_message_reactions`). `Message.getReactions()` de whatsapp-web.js falla con la versión actual de WhatsApp Web ("called find without an id"); se consulta con la clave del mensaje.
- Notas de voz: `voice=true` en `POST /chats/:id/attachments` y `POST /whatsapp/send-media` las manda con micrófono y onda, como las grabadas en el teléfono. Chrome y Edge graban Opus dentro de WebM, que WhatsApp rechaza (`InvalidMediaCheckRepairFailedType`). `src/lib/voiceNote.js` pasa los paquetes a Ogg sin volver a codificar y sin ffmpeg: no cambia la calidad y tarda unos 3 ms. El Ogg de Firefox pasa tal cual. Comprobado con WhatsApp Web sin vincular: una grabación del panel de 4,4 s queda como nota de voz de 4 s, y el WebM original es rechazado. Error `VOICE_FORMAT` (400) para otros formatos; con `caption` → 400.
- Fotos de perfil de las conversaciones (contactos y grupos). Se piden a WhatsApp solo para los chats que lista el panel. Van de a una por línea, con 2,5 a 4 s entre consultas y hasta 60 por hora, y se renuevan cada `AVATAR_REFRESH_HOURS` (168 por defecto; 0 las apaga). La imagen se guarda en `MEDIA_DIR/avatars`, porque las URLs de WhatsApp vencen. Solo se aceptan JPEG, PNG o WebP de hasta 1 MB y del CDN de WhatsApp por HTTPS. La limpieza por antigüedad no las borra. `GET /chats` y `GET /chats/:id` devuelven `avatarVersion` (sin la ruta interna). `GET /chats/:id/avatar` sirve la imagen con caché larga (la URL lleva la versión). Cada foto nueva se avisa por SSE (`chat.avatar`). Si la consulta falla, se reintenta en una hora. Migración `chat_avatar`: dos columnas que admiten null. Probado con la línea real: 42 fotos en unos 3 minutos, y un chat sin foto quedó marcado.
- Recuperación de adjuntos al conectar una línea: fotos, stickers y audios de los últimos `MEDIA_BACKFILL_DAYS` días (14 por defecto; 0 lo apaga) que quedaron sin archivo se bajan de a uno, con 1,5 s de pausa y hasta 200 por conexión. Lo que WhatsApp ya no tiene se saltea; se corta si la línea se desconecta.
- `BACKGROUND_JOBS=false`: arranca sin programados, limpieza de adjuntos ni entregas de webhooks, para probar contra una base con datos sin enviar nada.
- Registro de peticiones lentas (`SLOW_REQUEST_MS`, 3000 por defecto; 0 lo apaga) y de peticiones cortadas por el cliente, con el tiempo de cada etapa de autenticación (token, base, Clerk). Sin querystring ni datos del usuario.
- Derivación automática a una persona: cuando alguien responde a mano (panel, teléfono o API) el bot se pausa en esa conversación `humanTakeoverMinutes` (por número, 60 por defecto, 0 = nunca). No acorta pausas más largas ni reacciona a historial importado. Migración `20261213171430_human_takeover`.
- Menús y acciones en automatizaciones: `afterRuleId` (opciones de un menú: responden solo si el contacto acaba de recibirlo, 30 min, sin cooldown, hasta 3 niveles, sin ciclos), `addTagId` (poner etiqueta) y `pauseMinutes` (pausar el bot en la conversación). Pausa manual con `PATCH /chats/:id { botPausedUntil }`. El simulador elige igual que el motor. Migración `20261213170631_rule_menus_actions`.
- `POST /whatsapp/send-media`: enviar un archivo a un número (no hace falta conversación previa), para la API y el panel.
- Errores de validación genéricos en castellano (campo obligatorio, tipo inválido, fecha inválida) en toda la API.
- Webhooks salientes (`/api/v1/webhooks`): eventos `message.received`, `message.sent`, `message.status`, `session.status`; firma `X-Centralita-Signature` (HMAC-SHA256 con timestamp); cola persistente con reintentos (30 s → 6 h), desactivación automática tras 20 fallas seguidas, prueba (`ping`), historial de entregas y reenvío, rotación de secreto (guardado cifrado). Protección SSRF: sin redirecciones y sin destinos en la red interna, validado al guardar y al conectar. Migración `20261213164756_webhooks`.
- Mensajes programados que se repiten: `recurrence` (diario, días hábiles, semanal, mensual), `recurrenceUntil`, `timeZone`; el scheduler encola la próxima ocurrencia en la misma transacción al enviar o fallar; `POST /scheduled/:id/skip`. Migración `20261213163900_scheduled_recurrence`.
- Mini-CRM: etiquetas por usuario (`/tags`, colores, nombre único sin distinguir mayúsculas), `PUT /chats/:id/tags`, filtro `?tag=` en `GET /chats` y notas internas por conversación (`/chats/:id/notes`). Migración `20261213162459_chat_tags_notes`.
- Envío de adjuntos: `POST /chats/:id/attachments` (multipart: `file`, `caption?`, `replyTo?`), límite `MEDIA_UPLOAD_MAX_MB`; el archivo queda guardado al enviarlo. (`29f3115`)
- Responder citando: `replyTo` en `POST /chats/:id/messages`; los mensajes guardan la cita (`quoted*`). Migración `20261213000000_message_quote`. (`d4ace8f`)
- `npm start`/`npm run dev` aplican migraciones pendientes al arrancar; `npm run migrate`. (`c0c958d`)
- Búsqueda de texto en `GET /messages` (`search`, `chatId`); cursor inválido en `GET /chats` → 400. (`6edbea9`)
- `MEDIA_RETENTION_DAYS`: borrado opcional de adjuntos viejos en disco (por defecto no se borra nada). (`36d109f`)
- `MAX_ACTIVE_SESSIONS`: límite de líneas (Chromium) abiertas por servidor; 503 `SESSION_LIMIT` al superarlo. Por defecto sin límite. (`6959a9f`)
- `GET /chats/:id/messages` acepta `beforeId` (cursor timestamp+id: no se pierden mensajes del mismo segundo). (`d733c80`)
- CI en GitHub Actions: sintaxis, `prisma validate`, tests. (`62dc55c`)
- Variables `{{nombre}}`, `{{telefono}}`, `{{fecha}}`, `{{hora}}` se completan al enviar desde cualquier canal, con fecha/hora en la zona del negocio. (`04ef600`)
- Suite de tests (`npm test`, `node --test`, 25 tests) y `npm run check`. (`f520390`)
