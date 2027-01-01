const express = require("express");
const body_parser = require("body-parser");
const axios = require("axios");
const OpenAI = require("openai");
const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');

require("dotenv").config();

const { appendDealChatResumen } = require('./bitrixWebhookClient');

const app = express().use(body_parser.json());

// WhatsApp tokens
const token = process.env.TOKEN;
const mytoken = process.env.MYTOKEN;

// Messenger/Instagram tokens
const MESSENGER_PAGE_TOKEN = process.env.MESSENGER_PAGE_TOKEN;
const INSTAGRAM_PAGE_TOKEN = process.env.INSTAGRAM_PAGE_TOKEN;

// OpenAI & Bitrix
const apiKey = process.env.OPENAI_API_KEY;
// 🔥 MIGRACIÓN: ya no usamos ASSISTANT_ID (Assistants API).
// El modelo ahora se especifica directamente en cada llamada a responses.create().
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-5.5";
const BITRIX_WEBHOOK_BASE = process.env.BITRIX_WEBHOOK_BASE;
const FOLLOWUP_MESSAGES_TRIGGER_NUMBER = process.env.FOLLOWUP_MESSAGES_TRIGGER_NUMBER || 593999706271;
const FOLLOWUP_MESSAGES_TRIGGER_COMMAND = process.env.FOLLOWUP_MESSAGES_TRIGGER_COMMAND || "send follow up messages";

const openai = new OpenAI({
    apiKey: apiKey,
});

// =====================================================================
// VENDEDORES (se cambian en Render → Environment)
// =====================================================================
const soloDigitos = (v) => {
    const d = String(v || '').replace(/\D/g, '');
    return d.length === 10 && d.startsWith('0') ? '593' + d.slice(1) : d;
};

const vendedor = (prefijo, nombre, celular, userId) => ({
    nombre: process.env[`${prefijo}_NOMBRE`] || nombre,
    celular: soloDigitos(process.env[`${prefijo}_CELULAR`] || celular),
    userId: String(process.env[`${prefijo}_USER_ID`] || userId).trim()
});

const VENDEDORES_VILLA_VENETTO = [
    vendedor('VV_VENDEDOR1', 'Nancy', '+593992944308', '203'),
    vendedor('VV_VENDEDOR2', 'Galo Sarmiento', '+593996404203', '4')
];
const VENDEDOR_OTROS = vendedor('OTROS_VENDEDOR', 'Galo Sarmiento', '+593996404203', '4');

// Recibe copia de TODAS las citas y puede probar el bot como lead
const ADMIN_PHONE = soloDigitos(process.env.ADMIN_PHONE || '+593984679525');

// Reparto y campañas. Se guardan en disco; Render borra estos archivos en cada deploy.
const leerJson = (archivo, porDefecto) => {
    try {
        return JSON.parse(fsSync.readFileSync(archivo, 'utf8'));
    } catch {
        return porDefecto;
    }
};
const guardarJson = (archivo, datos) => {
    try {
        fsSync.writeFileSync(archivo, JSON.stringify(datos, null, 2));
    } catch (error) {
        console.error(`❌ No se pudo guardar ${archivo}:`, error.message);
    }
};

const reparto = leerJson('reparto_vendedores.json', { pendientes: [], leads: {} });
const campanas = leerJson('campanas.json', {});

const esVillaVenetto = (proyecto) => /villa\s*vene+t+o/i.test(proyecto || '');

// Si el lead ya existe en Bitrix (por ejemplo, después de un deploy), mantiene su vendedor
async function buscarVendedorEnBitrix(telefono) {
    if (!BITRIX_WEBHOOK_BASE || telefono === ADMIN_PHONE) return null;
    try {
        const params = new URLSearchParams();
        params.set('filter[PHONE]', '+' + telefono);
        params.append('select[]', 'ID');
        params.append('select[]', 'ASSIGNED_BY_ID');
        params.set('order[ID]', 'DESC');
        const res = await axios({
            method: 'POST',
            url: `${BITRIX_WEBHOOK_BASE.replace(/\/$/, '')}/crm.contact.list.json`,
            data: params.toString(),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 10000
        });
        return String(res.data?.result?.[0]?.ASSIGNED_BY_ID || '') || null;
    } catch (error) {
        console.error('⚠️ No se pudo consultar el vendedor en Bitrix:', error.response?.data || error.message);
        return null;
    }
}

// Villa Venetto: sorteo equilibrado (en cada ronda cada vendedor sale una vez).
// El mismo lead siempre queda con el mismo vendedor.
async function obtenerVendedor(telefono, proyecto) {
    if (!esVillaVenetto(proyecto)) return VENDEDOR_OTROS;

    const porId = (id) => VENDEDORES_VILLA_VENETTO.find(v => v.userId === id);

    let elegido = porId(reparto.leads[telefono]) || porId(await buscarVendedorEnBitrix(telefono));
    // Revisar otra vez: pudo asignarse mientras se consultaba Bitrix
    elegido = porId(reparto.leads[telefono]) || elegido;

    if (!elegido) {
        reparto.pendientes = reparto.pendientes.filter(porId);
        if (reparto.pendientes.length === 0) {
            const ids = VENDEDORES_VILLA_VENETTO.map(v => v.userId);
            if (Math.random() < 0.5) ids.reverse();
            reparto.pendientes = ids;
        }
        elegido = porId(reparto.pendientes.shift());
    }

    reparto.leads[telefono] = elegido.userId;
    guardarJson('reparto_vendedores.json', reparto);
    return elegido;
}

// Campaña: "ad" es la señal. Se copia todo lo que viene después, hasta el final del mensaje
// (ad 1234, ad1234, ad vv001, adpp001...). Devuelve "AD VV001" o null.
function leerCodigoAnuncio(texto) {
    const limpio = String(texto || '').trim().replace(/[\s.,;!)\]}"'*]+$/, '');
    const match = limpio.match(/\bAD[\s\-_:#]+([a-z0-9][^\n]{0,39})$/i)      // ad + separador + código
        || limpio.match(/\bAD([a-z]{0,4}[\-_]?\d[^\n]{0,39})$/i)             // código pegado: ad1234, advv001
        || limpio.match(/\bAD[\s\-_:#]*([a-z]{0,4}[\-_]?\d{2,}[a-z0-9\-_]*)\b/i); // el cliente escribió algo más
    return match ? `AD ${match[1].trim().replace(/\s+/g, ' ').toUpperCase()}` : null;
}

// El mismo código sin espacios ni nombre, para UTM Source: "AD VV001 (video)" → "ADVV001"
const codigoUtm = (campana) => String(campana || '').replace(/\(.*$/, '').replace(/[^a-z0-9]/gi, '').toUpperCase();

// Se conserva el primer código del cliente
function capturarCampana(userId, texto) {
    const codigo = campanas[userId] ? null : leerCodigoAnuncio(texto);
    if (codigo) {
        campanas[userId] = etiquetaCampana(codigo);
        guardarJson('campanas.json', campanas);
        console.log(`📊 Campaña detectada para ${userId}: ${campanas[userId]}`);
    }
}

// =====================================================================
// SEGUIMIENTO DEL LEAD: negociación, producto, etapa de cita y resumen
// =====================================================================
const seguimiento = leerJson('leads.json', {});
const temporizadoresResumen = new Map();
const MINUTOS_RESUMEN = Number(process.env.MINUTOS_RESUMEN) || 10;
const guardarSeguimiento = () => guardarJson('leads.json', seguimiento);

// Lo que Sofía ya sabe de quien recibió una plantilla (ver seguimientoFrio.js)
const contextoCliente = (userId) => seguimiento[userId]?.contexto ? `\n\n${seguimiento[userId].contexto}` : '';

async function bitrix(metodo, datos) {
    const res = await axios({
        method: 'POST',
        url: `${BITRIX_WEBHOOK_BASE.replace(/\/$/, '')}/${metodo}.json`,
        data: datos,
        headers: { 'Content-Type': 'application/json' },
        timeout: 15000
    });
    return res.data?.result;
}
const detalle = (error) => JSON.stringify(error.response?.data || error.message);
const normalizar = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

async function agregarProducto(dealId, proyecto) {
    try {
        const productos = await bitrix('crm.product.list', { select: ['ID', 'NAME'] }) || [];
        const buscado = normalizar(proyecto);
        const producto = productos.find(x => buscado && buscado.includes(normalizar(x.NAME)));
        if (!producto) {
            console.log(`⚠️ No hay un producto en Bitrix para el proyecto "${proyecto}"`);
            return;
        }
        await bitrix('crm.deal.productrows.set', { id: dealId, rows: [{ PRODUCT_ID: producto.ID, PRICE: 0, QUANTITY: 1 }] });
        console.log(`🏠 Producto "${producto.NAME}" agregado a la negociación ${dealId}`);
    } catch (error) {
        console.error('⚠️ No se pudo agregar el producto:', detalle(error));
    }
}

async function moverAGestionDeCita(dealId) {
    try {
        const deal = await bitrix('crm.deal.get', { id: dealId });
        const categoria = Number(deal.CATEGORY_ID) || 0;
        const etapas = await bitrix('crm.status.list', {
            filter: { ENTITY_ID: categoria ? `DEAL_STAGE_${categoria}` : 'DEAL_STAGE' },
            order: { SORT: 'ASC' }
        }) || [];
        const destino = etapas.find(e => /gesti.*cita/.test(normalizar(e.NAME)));
        if (!destino) {
            console.error('⚠️ No encontré la etapa de gestión de cita. Etapas:', etapas.map(e => e.NAME).join(' | '));
            return;
        }
        // Nunca retrocede una negociación que ya está más adelante
        const actual = etapas.find(e => e.STATUS_ID === deal.STAGE_ID);
        if (actual && Number(actual.SORT) >= Number(destino.SORT)) return;
        await bitrix('crm.deal.update', { id: dealId, fields: { STAGE_ID: destino.STATUS_ID } });
        console.log(`📅 Negociación ${dealId} movida a "${destino.NAME}"`);
    } catch (error) {
        console.error('⚠️ No se pudo cambiar la etapa:', detalle(error));
    }
}

// Si un deploy borró leads.json, busca la negociación por el teléfono
async function buscarNegociacion(telefono) {
    try {
        const contactos = await bitrix('crm.contact.list', { filter: { PHONE: '+' + telefono }, select: ['ID'], order: { ID: 'DESC' } });
        if (!contactos?.length) return null;
        const deals = await bitrix('crm.deal.list', { filter: { CONTACT_ID: contactos[0].ID, CLOSED: 'N' }, select: ['ID'], order: { ID: 'DESC' } });
        return deals?.[0]?.ID || null;
    } catch (error) {
        console.error('⚠️ No se pudo buscar la negociación:', detalle(error));
        return null;
    }
}

async function registrarCita(senderId, telefono, cita) {
    const lead = seguimiento[senderId] || (seguimiento[senderId] = {});
    lead.citaNueva = true;
    lead.conCita = true;
    lead.cita = cita;
    clearTimeout(temporizadoresInsistencia.get(senderId));
    lead.dealId = lead.dealId || await buscarNegociacion(telefono);
    // Si todavía no hay negociación, se mueve apenas se registre
    if (lead.dealId) {
        await moverAGestionDeCita(lead.dealId);
        await crearRecordatorio(lead);
    } else lead.citaPendiente = true;
    guardarSeguimiento();
}

// El resumen se pide aparte al modelo, con toda la conversación, sin alterarla
async function escribirResumen(userId) {
    clearTimeout(temporizadoresResumen.get(userId));
    temporizadoresResumen.delete(userId);
    const lead = seguimiento[userId];
    if (!lead?.dealId) return;
    lead.citaNueva = false;

    const anterior = lead.resumen;
    let texto = '';
    try {
        const previousResponseId = responseIdCache.get(userId);
        if (previousResponseId) {
            const respuesta = await openai.responses.create({
                model: OPENAI_MODEL,
                instructions: 'Eres un asistente interno que escribe notas para el CRM. No le hablas al cliente. Usa solo lo que aparece en la conversación.',
                previous_response_id: previousResponseId,
                input: (anterior
                    ? `Ya existe este resumen en el CRM:\n${anterior}\n\nEscribe SOLO las novedades posteriores. Si no hay nada relevante, responde exactamente SIN NOVEDADES.`
                    : 'Escribe el resumen de esta conversación para el vendedor.')
                    + '\nPárrafos cortos, sin viñetas: proyecto, preguntas del cliente, qué se le envió (catálogo, video, ubicación), cita, objeciones, nivel de interés y próximos pasos.'
            });
            texto = String(respuesta.output_text || '').trim();
        }
    } catch (error) {
        console.error('⚠️ No se pudo generar el resumen:', error.message);
    }
    if (!texto && !anterior) texto = lead.comentarios || '';
    if (!texto || /^SIN NOVEDADES/i.test(texto)) return;

    try {
        const campana = campanas[userId];
        const titulo = (campana ? `📊 CAMPAÑA: ${campana}\n\n` : '') + (anterior ? '📋 NOVEDADES:\n\n' : '📋 RESUMEN DE CONVERSACIÓN:\n\n');
        await bitrix('crm.timeline.comment.add', { fields: { ENTITY_ID: lead.dealId, ENTITY_TYPE: 'deal', COMMENT: titulo + texto } });
        lead.resumen = anterior ? `${anterior}\n${texto}` : texto;
        guardarSeguimiento();
        console.log(`📋 Resumen agregado a la negociación ${lead.dealId}`);
    } catch (error) {
        console.error('⚠️ No se pudo guardar el resumen:', detalle(error));
    }
}

// Se llama después de cada respuesta: 10 minutos sin mensajes, o de inmediato si hubo cita
function programarResumen(userId) {
    const lead = seguimiento[userId];
    if (!lead?.dealId) return;
    clearTimeout(temporizadoresResumen.get(userId));
    if (lead.citaNueva) return escribirResumen(userId);
    temporizadoresResumen.set(userId, setTimeout(() => escribirResumen(userId), MINUTOS_RESUMEN * 60 * 1000));
}

// Nombre del anuncio según la lista "AD 1234 = utm" de sofia-instructions.txt
function etiquetaCampana(codigo) {
    const clave = (v) => String(v).replace(/[^a-z0-9]/gi, '').toUpperCase();
    for (const [, numero, nombre] of SYSTEM_INSTRUCTIONS.matchAll(/^[ \t]*AD[ \t_-]*([^=\n]+?)[ \t]*=[ \t]*(.+?)[ \t\r]*$/gim)) {
        if (clave(`AD${numero}`) === clave(codigo)) return `${codigo} (${nombre})`;
    }
    return codigo;
}

async function enviarMensaje(userId, texto, phone_no_id, token, platform) {
    if (platform !== 'whatsapp') return sendMessageToFacebook(userId, texto, token);
    await axios({
        method: "POST",
        url: `https://graph.facebook.com/v18.0/${phone_no_id}/messages?access_token=${token}`,
        data: { messaging_product: "whatsapp", to: userId, text: { body: texto } },
        headers: { "Content-Type": "application/json" }
    });
}

// Parte la respuesta en mensajes. Si el modelo olvida la marca, se detecta por el texto.
const ESPERA_CITA_MS = (Number(process.env.SEGUNDOS_ANTES_DE_CITA) || 60) * 1000;
const citasPorProponer = new Map();

function partirRespuesta(respuesta) {
    let texto = String(respuesta);
    if (!texto.includes('[[SEPARAR]]') && /soy Sof[ií]a/i.test(texto)) {
        texto = texto.replace(/\s+(?=¿Me (podr[ií]as|puedes|das)[^?]*nombre)/i, '[[SEPARAR]]');
    }
    if (!texto.includes('[[ESPERA]]') && /https?:\/\//.test(texto)) {
        const m = texto.match(/\n\s*(?=Ser[ií]a ideal|¿Te gustar[ií]a (agendar|visitar|coordinar))/i);
        if (m && m.index > texto.indexOf('http')) texto = texto.slice(0, m.index) + '[[ESPERA]]' + texto.slice(m.index);
    }
    const limpiar = (t) => t.split('[[SEPARAR]]').map(x => x.replace(/\[\[[A-Z]+\]\]/g, '').trim()).filter(Boolean);
    const [ahora, ...resto] = texto.split('[[ESPERA]]');
    return { ahora: limpiar(ahora), despues: limpiar(resto.join('\n')) };
}

async function enviarRespuesta(userId, respuesta, phone_no_id, token, platform) {
    const { ahora, despues } = partirRespuesta(respuesta);
    for (const [n, parte] of ahora.entries()) {
        if (n > 0) await delay(1500);
        await enviarMensaje(userId, parte, phone_no_id, token, platform);
    }
    if (!despues.length) return;
    // Si el cliente escribe antes, se cancela (ver scheduleProcessing)
    citasPorProponer.set(userId, setTimeout(async () => {
        citasPorProponer.delete(userId);
        try {
            for (const parte of despues) await enviarMensaje(userId, parte, phone_no_id, token, platform);
            console.log(`✅ Propuesta de cita enviada a ${userId}`);
        } catch (error) {
            console.error('❌ No se pudo enviar la propuesta de cita:', error.message);
        }
    }, ESPERA_CITA_MS));
}

// La fecha va en cada llamada para que "mañana" o "el sábado" sean un día concreto
function fechaActual() {
    const ahora = new Intl.DateTimeFormat('es-EC', { timeZone: 'America/Guayaquil', dateStyle: 'full', timeStyle: 'short', hour12: false }).format(new Date());
    return `\n\nFECHA Y HORA ACTUAL EN ECUADOR: ${ahora}. Úsala para convertir "mañana" o "el sábado" en fechaHora. Si el día u hora de la cita no están claros o caen fuera del horario de visitas, confírmalos con el cliente antes de agendar.`;
}

// Actividad "Confirmar cita" en la negociación, con aviso antes de la hora
const MINUTOS_RECORDATORIO = Number(process.env.MINUTOS_RECORDATORIO) || 60;

function fechaDeCita(fechaHora) {
    const m = String(fechaHora || '').match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
    if (m) {
        const iso = `${m[1]}T${m[2]}:00-05:00`;
        if (new Date(iso).getTime() > Date.now()) return { deadline: iso, confirmada: true };
    }
    // Sin hora clara: mañana a las 9:00 de Ecuador
    const manana = new Date(Date.now() - 5 * 3600000 + 86400000).toISOString().slice(0, 10);
    return { deadline: `${manana}T09:00:00-05:00`, confirmada: false };
}

async function crearRecordatorio(lead) {
    const cita = lead.cita;
    if (!cita || !lead.dealId) return;
    try {
        const deal = await bitrix('crm.deal.get', { id: lead.dealId });
        const { deadline, confirmada } = fechaDeCita(cita.fechaHora);
        const datos = {
            ownerTypeId: 2,
            ownerId: lead.dealId,
            deadline,
            title: `${confirmada ? 'Confirmar cita' : 'Confirmar horario de cita'} - ${cita.nombre} - ${cita.proyecto}`,
            description: `Cliente: ${cita.nombre}\nTeléfono: +${cita.telefono}\nPidió: ${cita.texto}`,
            responsibleId: Number(deal?.ASSIGNED_BY_ID || cita.userId),
            pingOffsets: [MINUTOS_RECORDATORIO]
        };
        if (lead.actividadId) {
            await bitrix('crm.activity.todo.update', { id: lead.actividadId, ...datos });
        } else {
            lead.actividadId = (await bitrix('crm.activity.todo.add', datos))?.id;
        }
        guardarSeguimiento();
        console.log(`⏰ Recordatorio ${lead.actividadId} en la negociación ${lead.dealId}: ${deadline}`);
    } catch (error) {
        console.error('⚠️ No se pudo crear el recordatorio:', detalle(error));
    }
}

// Una sola insistencia si el cliente deja de responder y no hay cita
const MINUTOS_INSISTENCIA = Number(process.env.MINUTOS_INSISTENCIA) || 10;
const temporizadoresInsistencia = new Map();

function programarInsistencia(userId, phone_no_id, token, platform) {
    clearTimeout(temporizadoresInsistencia.get(userId));
    const lead = seguimiento[userId];
    if (lead?.insistido || lead?.conCita) return;
    const espera = MINUTOS_INSISTENCIA * 60000 + (citasPorProponer.has(userId) ? ESPERA_CITA_MS : 0);
    temporizadoresInsistencia.set(userId, setTimeout(() => insistir(userId, phone_no_id, token, platform), espera));
}

async function insistir(userId, phone_no_id, token, platform) {
    temporizadoresInsistencia.delete(userId);
    const previousResponseId = responseIdCache.get(userId);
    const clienteEscribio = () => userTimers.has(userId) || userQueues.get(userId)?.processing || responseIdCache.get(userId) !== previousResponseId;
    const lead = seguimiento[userId] || (seguimiento[userId] = {});
    if (!previousResponseId || lead.insistido || lead.conCita || clienteEscribio()) return;

    try {
        const respuesta = await openai.responses.create({
            model: OPENAI_MODEL,
            instructions: SYSTEM_INSTRUCTIONS + fechaActual() + contextoCliente(userId),
            previous_response_id: previousResponseId,
            input: `[SYSTEM: El cliente no ha respondido en ${MINUTOS_INSISTENCIA} minutos. Escribe UN solo mensaje corto y amable, relacionado con lo último que se habló, invitando a continuar o a agendar una visita. No repitas enlaces ni precios. Responde exactamente NO_INSISTIR si dijo que no le interesa, pidió que no le escriban, se despidió, busca algo que no ofrecemos o preguntaba por empleo.]`
        });
        const texto = String(respuesta.output_text || '').replace(/\[\[[A-Z]+\]\]/g, ' ').trim();
        if (!texto || /NO_INSISTIR/i.test(texto) || clienteEscribio()) return;

        await enviarMensaje(userId, texto, phone_no_id, token, platform);
        lead.insistido = true;
        guardarSeguimiento();
        await saveThreadToFile(userId, respuesta.id);
        console.log(`🔔 Insistencia enviada a ${userId}`);
    } catch (error) {
        console.error('⚠️ No se pudo insistir:', error.response?.data ? detalle(error) : error.message);
    }
}

// En WhatsApp el teléfono del lead es SIEMPRE el del remitente.
// En Messenger/Instagram es el que dio el cliente.
function resolverTelefonoLead(numeroDelModelo, senderId, platform) {
    if (platform === 'whatsapp') return soloDigitos(senderId);
    const numero = soloDigitos(numeroDelModelo);
    const internos = [ADMIN_PHONE, VENDEDOR_OTROS.celular, ...VENDEDORES_VILLA_VENETTO.map(v => v.celular)];
    const valido = /^[0-9]{10,15}$/.test(numero) && numero !== soloDigitos(senderId) && !internos.includes(numero);
    return valido ? numero : null;
}

// Solo para pruebas: ADMIN_PHONE escribe "reiniciar" y empieza de cero
async function reiniciarConversacion(userId) {
    clearTimeout(userTimers.get(userId));
    userTimers.delete(userId);
    userQueues.delete(userId);
    responseIdCache.delete(userId);
    delete reparto.leads[userId];
    delete campanas[userId];
    delete seguimiento[userId];
    clearTimeout(temporizadoresInsistencia.get(userId));
    clearTimeout(citasPorProponer.get(userId));
    clearTimeout(temporizadoresResumen.get(userId));
    guardarSeguimiento();
    guardarJson('reparto_vendedores.json', reparto);
    guardarJson('campanas.json', campanas);
    const usuarios = leerJson('users_threads.json', []);
    guardarJson('users_threads.json', usuarios.filter(u => u['customer phone number'] !== userId));
}

// 🔥 CACHE para deduplicación de mensajes (en memoria)
const processedMessages = new Set();
const CACHE_CLEANUP_INTERVAL = 3600000; // 1 hora
const CACHE_MAX_SIZE = 10000;

// 🔥 Sistema de colas por usuario
const userQueues = new Map();
const userLocks = new Map();
const userTimers = new Map();

// 🔥 MIGRACIÓN: threadCache → responseIdCache
// En Assistants API guardábamos un "thread id" persistente por número de teléfono.
// En Responses API, el equivalente es el "previous_response_id" de la ÚLTIMA
// respuesta de ese usuario. Cada nueva llamada lo usa para encadenar el
// historial de la conversación (ver guía oficial de migración de OpenAI).
const responseIdCache = new Map();

// Configuración de debounce
const DEBOUNCE_TIME = 20000; // 20 segundos

// Limpiar cache periódicamente
setInterval(() => {
    if (processedMessages.size > CACHE_MAX_SIZE) {
        processedMessages.clear();
        console.log('📦 Message cache cleared');
    }
}, CACHE_CLEANUP_INTERVAL);

// =====================================================================
// 🔥 MIGRACIÓN: INSTRUCTIONS Y TOOLS — antes vivían en el dashboard de
// OpenAI (objeto "Assistant"). Responses API no tiene Assistants, así que
// las instrucciones y los tools se mandan en CADA llamada a responses.create().
// =====================================================================

// El prompt vive en sofia-instructions.txt. Si falta o está vacío, el deploy falla
// a propósito para que Sofía nunca atienda sin instrucciones.
const SYSTEM_INSTRUCTIONS = fsSync.readFileSync(path.join(__dirname, 'sofia-instructions.txt'), 'utf8').trim();
if (!SYSTEM_INSTRUCTIONS) throw new Error('sofia-instructions.txt está vacío');

// Marcas internas para partir mensajes. El cliente nunca las ve (ver enviarRespuesta).
const REGLAS_DE_ENVIO = `

REGLAS TÉCNICAS DE ENVÍO (marcas internas del sistema):
1. En tu primer mensaje, escribe [[SEPARAR]] entre tu presentación y el pedido del nombre.
2. Cuando envíes enlaces (catálogo, video o ubicación) y además propongas la visita o cita, escribe [[ESPERA]] justo antes de la propuesta.`;

// 🔥 MIGRACIÓN: formato de tools para Responses API.
// Diferencia clave vs Assistants/Chat Completions: aquí NO se envuelve en
// { type: "function", function: {...} } — los campos van planos:
// { type: "function", name, description, parameters, strict }.
// Solo incluimos las 2 funciones CONFIRMADAS como activas y en uso real.
// appendDealChatResumen queda fuera por ahora (bug pendiente: nunca recibe
// un dealId válido porque addCustomerContactAndProjectToCRM no lo devuelve).
const TOOLS = [
    {
        type: "function",
        name: "addCustomerContactAndProjectToCRM",
        description: "Registra un lead en el CRM de Bitrix24. IMPORTANTE: Debes leer el mensaje [SYSTEM: ...] al inicio para saber si tienes o no el número del cliente.",
        strict: false,
        parameters: {
            type: "object",
            properties: {
                recipientNumber: {
                    type: "string",
                    description: "OBLIGATORIO: Número de teléfono del cliente en formato +593XXXXXXXXX. REGLAS: (1) Para WhatsApp: usa EXACTAMENTE el número que aparece en [SYSTEM: El número de teléfono de este cliente es: ...] al inicio del mensaje. COPIA Y PEGA ese número. (2) Para Messenger/Instagram: usa el número que el cliente te proporcionó después de pedírselo. IMPORTANTE: Antepón el símbolo + antes del número (ejemplo: +593991234567). Nunca inventes números."
                },
                firstName: {
                    type: "string",
                    description: "Primer nombre del cliente"
                },
                lastName: {
                    type: "string",
                    description: "Apellido(s) del cliente"
                },
                email: {
                    type: "string",
                    description: "Correo electrónico del cliente (opcional, puede estar vacío si no lo proporcionó)"
                },
                projectName: {
                    type: "string",
                    description: "Nombre exacto del proyecto de interés (Porto Alegre, Belo Horizonte, etc.). NUNCA usar 'General Inquire', siempre especificar el proyecto concreto."
                },
                comments: {
                    type: "string",
                    description: "Resumen ejecutivo COMPLETO y NARRATIVO de toda la conversación. Debe incluir: cómo inició contacto, proyecto(s) mencionados, información proporcionada, si enviaste catálogo y a qué correo, preguntas sobre Crédito VIP/financiamiento, dudas sobre entrada/plazos, si quiere visitar (fecha/día), objeciones expresadas, nivel de interés (ALTO/MEDIO/BAJO), y próximos pasos. Escribe en párrafos cortos, NO uses bullets. Ejemplo: 'Cliente inició consulta sobre departamentos en Valle de los Chillos. Se le informó sobre Porto Alegre: 24 departamentos con Crédito VIP. Mostró interés en departamentos de 2 habitaciones desde $76,900. Preguntó sobre Crédito VIP - se explicó tasa 4.99% anual, financiamiento 95%, 20 años plazo. Solicitó catálogo - enviado a email@example.com. Interesado en visitar este sábado. NIVEL DE INTERÉS: ALTO. PRÓXIMOS PASOS: Coordinar visita sábado.'"
                },
                conversationHistory: {
                    type: "array",
                    items: { type: "string" },
                    description: "Array opcional con todos los mensajes intercambiados en la conversación"
                }
            },
            required: ["recipientNumber", "firstName", "lastName", "projectName"]
        }
    },
    {
        type: "function",
        name: "sendApptNotificationToSalesMan",
        description: "Notifica al vendedor cuando un cliente agenda una cita. IMPORTANTE: Debes leer el mensaje [SYSTEM: ...] al inicio para saber si tienes o no el número del cliente.",
        strict: false,
        parameters: {
            type: "object",
            properties: {
                fechaHora: {
                    type: "string",
                    description: "Fecha y hora de la cita en formato ISO, hora de Ecuador (ejemplo: 2027-01-02T10:00:00-05:00), calculada con la FECHA Y HORA ACTUAL. Déjalo vacío si el cliente no dio día y hora claros."
                },
                recipientNumber: {
                    type: "string",
                    description: "OBLIGATORIO: Número de teléfono del cliente en formato +593XXXXXXXXX. REGLAS: (1) Para WhatsApp: usa EXACTAMENTE el número que aparece en [SYSTEM: El número de teléfono de este cliente es: ...] al inicio del mensaje. COPIA Y PEGA ese número, NO inventes. (2) Para Messenger/Instagram: usa el número que el cliente te proporcionó en la conversación después de que se lo pediste. Nunca inventes números."
                },
                recipientName: {
                    type: "string",
                    description: "Nombre completo del cliente tal como lo proporcionó"
                },
                date: {
                    type: "string",
                    description: "Fecha de la cita (puede ser 'mañana', 'el sábado', o fecha específica como '15 de febrero')"
                },
                time: {
                    type: "string",
                    description: "Hora de la cita en formato de 12h o 24h (ejemplo: '2pm' o '14:00')"
                },
                projectName: {
                    type: "string",
                    description: "Nombre exacto del proyecto inmobiliario (Porto Alegre, Belo Horizonte, etc.)"
                }
            },
            required: ["recipientNumber", "recipientName", "date", "time", "projectName"]
        }
    }
];

// 🔥 MIGRACIÓN: loadThreadsFromFile — mantenemos el mismo archivo
// users_threads.json y la misma clave 'thread id' por compatibilidad con
// los leads ya guardados. Lo único que cambia es que ese valor ahora es
// un previous_response_id de Responses API, no un thread id de Assistants.
async function loadThreadsFromFile() {
    try {
        if (!fsSync.existsSync('users_threads.json')) {
            console.log('📝 Creating new users_threads.json file');
            await fs.writeFile('users_threads.json', JSON.stringify([], null, 2));
            return;
        }

        const data = await fs.readFile('users_threads.json', 'utf8');
        const usersThreads = JSON.parse(data);

        usersThreads.forEach(user => {
            if (user['thread id']) {
                responseIdCache.set(user['customer phone number'], user['thread id']);
            }
        });

        console.log(`✅ Loaded ${responseIdCache.size} previous_response_id(s) from file into cache`);
    } catch (error) {
        console.error('❌ Error loading threads:', error.message);
    }
}

// 🔥 MIGRACIÓN: saveThreadToFile — guarda el previous_response_id más
// reciente de cada usuario (antes guardaba el thread id de Assistants API).
async function saveThreadToFile(phoneNumber, responseId) {
    try {
        responseIdCache.set(phoneNumber, responseId);

        let usersThreads = [];
        if (fsSync.existsSync('users_threads.json')) {
            const data = await fs.readFile('users_threads.json', 'utf8');
            usersThreads = JSON.parse(data);
        }

        const existingIndex = usersThreads.findIndex(user => user['customer phone number'] === phoneNumber);

        if (existingIndex >= 0) {
            usersThreads[existingIndex]['thread id'] = responseId;
        } else {
            usersThreads.push({
                'customer phone number': phoneNumber,
                appointment_made: false,
                'thread id': responseId
            });
        }

        await fs.writeFile('users_threads.json', JSON.stringify(usersThreads, null, 2));
        console.log(`💾 Response id saved for ${phoneNumber}`);
    } catch (error) {
        console.error('❌ Error saving thread:', error.message);
    }
}

// 🔥 Inicializar cola para un usuario
function initializeQueue(userId) {
    if (!userQueues.has(userId)) {
        userQueues.set(userId, {
            messages: [],
            processing: false,
            lastActivity: Date.now()
        });
        console.log(`📥 Queue initialized for user: ${userId}`);
    }
}

// 🔥 Procesar cola de mensajes
async function processMessageQueue(userId, phone_no_id, token, platform = 'whatsapp') {
    const queue = userQueues.get(userId);
    
    if (!queue) {
        console.log(`⚠️ No queue found for user: ${userId}`);
        return;
    }
    
    if (queue.processing) {
        console.log(`⏳ Queue already processing for user: ${userId}`);
        return;
    }
    
    if (queue.messages.length === 0) {
        console.log(`📭 No messages in queue for ${userId}`);
        return;
    }
    
    queue.processing = true;
    queue.lastActivity = Date.now();
    
    console.log(`🔄 Processing ${queue.messages.length} messages for ${userId}`);
    
    try {
        const allMessages = queue.messages.map(m => m.text);
        const combinedMessage = allMessages.join('\n\n');
        
        console.log(`📨 Combined message from ${userId}:\n"${combinedMessage}"`);
        console.log(`📊 Total messages combined: ${allMessages.length}`);
        
        queue.messages = [];
        
        // Si es la respuesta de un lead frío, actualiza Bitrix y agrega el contexto
        const frio = platform === 'whatsapp'
            ? await seguimientoFrio.alRecibirMensaje(userId, combinedMessage)
            : { mensaje: combinedMessage };
        if (frio.respuesta) {
            await enviarMensaje(userId, frio.respuesta, phone_no_id, token, platform);
            return;
        }

        const assistantResponse = await getAssistantResponse(
            frio.mensaje,
            phone_no_id,
            token,
            userId,
            platform
        );
        
        console.log(`🤖 Assistant response for ${userId}:`, assistantResponse);
        
        await enviarRespuesta(userId, assistantResponse, phone_no_id, token, platform);
        programarInsistencia(userId, phone_no_id, token, platform);
        
        console.log(`✅ Response sent to ${userId}`);
        Promise.resolve(programarResumen(userId)).catch(e => console.error('⚠️ Resumen:', e.message));
        
    } catch (error) {
        console.error(`❌ Error processing messages for ${userId}:`, error.message);
        
        try {
            const errorMsg = "Perdón, hubo un problema procesando tu mensaje. ¿Puedes intentar de nuevo?";
            if (platform === 'whatsapp') {
                await axios({
                    method: "POST",
                    url: `https://graph.facebook.com/v13.0/${phone_no_id}/messages?access_token=${token}`,
                    data: {
                        messaging_product: "whatsapp",
                        to: userId,
                        text: { body: errorMsg }
                    },
                    headers: { "Content-Type": "application/json" }
                });
            } else {
                await sendMessageToFacebook(userId, errorMsg, token);
            }
        } catch (sendError) {
            console.error(`❌ Failed to send error message to ${userId}:`, sendError.message);
        }
    } finally {
        queue.processing = false;
        queue.lastActivity = Date.now();
        console.log(`✅ Queue processing completed for ${userId}`);
    }
}

// 🔥 Limpiar colas inactivas
setInterval(() => {
    const now = Date.now();
    const INACTIVE_THRESHOLD = 30 * 60 * 1000;
    
    for (const [userId, queue] of userQueues.entries()) {
        if (!queue.processing && queue.messages.length === 0) {
            if (now - queue.lastActivity > INACTIVE_THRESHOLD) {
                userQueues.delete(userId);
                if (userTimers.has(userId)) {
                    clearTimeout(userTimers.get(userId));
                    userTimers.delete(userId);
                }
                console.log(`🧹 Removed inactive queue for ${userId}`);
            }
        }
    }
}, 30 * 60 * 1000);

// 🔥 Programar procesamiento con debounce
function scheduleProcessing(userId, phone_no_id, token, platform) {
    clearTimeout(temporizadoresInsistencia.get(userId));
    clearTimeout(temporizadoresResumen.get(userId));
    clearTimeout(citasPorProponer.get(userId));
    if (userTimers.has(userId)) {
        clearTimeout(userTimers.get(userId));
        console.log(`⏰ Reset timer for ${userId} - waiting for more messages...`);
    }
    
    const timer = setTimeout(() => {
        console.log(`⏰ Timer finished for ${userId} - processing messages now`);
        userTimers.delete(userId);
        processMessageQueue(userId, phone_no_id, token, platform).catch(error => {
            console.error('❌ Error in scheduled message processing:', error);
        });
    }, DEBOUNCE_TIME);
    
    userTimers.set(userId, timer);
    
    const queue = userQueues.get(userId);
    console.log(`⏰ Timer set for ${userId} - will process ${queue.messages.length} message(s) in 20 seconds`);
}

// Seguimiento a leads fríos (ver seguimientoFrio.js). Apagado si SEGUIMIENTO_ACTIVO no es "si".
const seguimientoFrio = require('./seguimientoFrio')({
    app, bitrix, openai, modelo: OPENAI_MODEL, seguimiento, guardarSeguimiento,
    responseIdCache, saveThreadToFile, soloDigitos, normalizar, codigoUtm,
    vendedores: [...VENDEDORES_VILLA_VENETTO, VENDEDOR_OTROS], adminPhone: ADMIN_PHONE
});

app.listen(8000 || process.env.PORT, async () => {
    console.log("🚀 Webhook is listening");
    await loadThreadsFromFile();
});

app.get("/webhook", (req, res) => {
    let mode = req.query["hub.mode"];
    let challenge = req.query["hub.challenge"];
    let token = req.query["hub.verify_token"];

    if (mode && token) {
        if (mode === "subscribe" && token === mytoken) {
            console.log("Webhook verified");
            res.status(200).send(challenge);
        } else {
            res.status(403).send("Forbidden");
        }
    }
});

const followUpFunction = async (phone_no_id, token) => {
    try {
        if (!fsSync.existsSync('users_threads.json')) {
            console.log('users_threads.json does not exist yet');
            return;
        }

        const data = await fs.readFile('users_threads.json', 'utf8');
        const usersThreads = JSON.parse(data);

        for (const userThread of usersThreads) {
            const phoneNumber = userThread['customer phone number'];
            const appointmentMade = userThread.appointment_made || false;

            if (!appointmentMade) {
                try {
                    const followUpMessage = "Hi there, I hope this message finds you well. Following up our previous conversation, you always have an option of booking an appointment with our sales team. Just let me know and I'll schedule one for you!";
                    await axios({
                        method: "POST",
                        url: `https://graph.facebook.com/v13.0/${phone_no_id}/messages?access_token=${token}`,
                        data: {
                            messaging_product: "whatsapp",
                            to: phoneNumber,
                            type: "text",
                            text: { body: followUpMessage }
                        },
                        headers: { "Content-Type": "application/json" }
                    });
                    console.log(`Follow-up message sent successfully to ${phoneNumber}`);
                } catch (error) {
                    console.error(`Error sending follow-up message to ${phoneNumber}:`, error);
                }
            }
        }
    } catch (err) {
        console.error('Error reading file:', err);
    }
};

// 🚨🚨🚨 FUNCIÓN DE NOTIFICACIÓN DE CITAS - CON LOGS SÚPER VISIBLES 🚨🚨🚨
const sendApptNotificationToSalesMan = async (phone_no_id, token, leadPhoneNumber, recipientName, date, time, projectName, platform = 'whatsapp', senderId = leadPhoneNumber, fechaHora = '') => {
    console.log('🚨 APPOINTMENT NOTIFICATION:', { leadPhoneNumber, recipientName, date, time, projectName, platform });

    try {
        const phoneId = platform === 'whatsapp' ? phone_no_id : process.env.WHATSAPP_PHONE_ID;
        const whatsappToken = platform === 'whatsapp' ? token : process.env.TOKEN;
        if (!phoneId || !whatsappToken) {
            console.error('❌ Falta WHATSAPP_PHONE_ID o TOKEN: no se puede notificar la cita');
            return "Error notifying salesman";
        }

        const seller = await obtenerVendedor(leadPhoneNumber, projectName);
        console.log(`👤 Cita asignada a ${seller.nombre} (ID ${seller.userId})`);

        // WhatsApp rechaza parámetros vacíos o con saltos de línea
        const limpio = (v) => String(v || '').replace(/\s+/g, ' ').trim() || 'Por confirmar';
        const parameters = [recipientName, '+' + leadPhoneNumber, date, time, projectName]
            .map(v => ({ type: 'text', text: limpio(v) }));

        const enviar = async (destino, etiqueta, parametros = parameters) => {
            try {
                const response = await axios.post(
                    `https://graph.facebook.com/v18.0/${phoneId}/messages`,
                    {
                        messaging_product: 'whatsapp',
                        to: destino,
                        type: 'template',
                        template: {
                            name: 'salesman_appoimant_contact',
                            language: { code: 'es' },
                            components: [{ type: 'body', parameters: parametros }]
                        }
                    },
                    { headers: { Authorization: `Bearer ${whatsappToken}`, 'Content-Type': 'application/json' } }
                );
                console.log(`✅ Notificación aceptada para ${etiqueta} (${destino}):`, response.data?.messages?.[0]?.id);
                return true;
            } catch (error) {
                console.error(`❌ Falló la notificación a ${etiqueta} (${destino}):`, JSON.stringify(error.response?.data || error.message));
                return false;
            }
        };

        const enviadoVendedor = await enviar(seller.celular, seller.nombre);
        const enviadoAdmin = seller.celular === ADMIN_PHONE ? enviadoVendedor : await enviar(ADMIN_PHONE, 'administrador',
            parameters.map((p, i) => i === 4 ? { ...p, text: `${p.text} - ${seller.nombre}` } : p));

        if (!enviadoVendedor && !enviadoAdmin) return "Error notifying salesman";

        await registrarCita(senderId, leadPhoneNumber, {
            fechaHora, texto: `${date || ''} ${time || ''}`.trim(), nombre: recipientName,
            proyecto: projectName, telefono: leadPhoneNumber, userId: seller.userId
        });

        const usuarios = leerJson('users_threads.json', []);
        const usuario = usuarios.find(u => u['customer phone number'] === senderId);
        if (usuario) {
            usuario.appointment_made = true;
            guardarJson('users_threads.json', usuarios);
        }

        return "Thank you for booking the appointment. We'll get back to you soon.";
    } catch (error) {
        console.error('❌ ERROR IN APPOINTMENT NOTIFICATION:', error.message, error.stack);
        return "Error notifying salesman";
    }
};

// 🚨🚨🚨 FUNCIÓN DE REGISTRO EN CRM - CON ASIGNACIÓN DE VENDEDOR 🚨🚨🚨
async function addCustomerContactAndProjectToCRM(
    phone_no_id, 
    token, 
    leadPhoneNumber,
    firstName, 
    lastName, 
    email = '', 
    projectName, 
    comments = '',
    conversationHistory = [],
    senderId = leadPhoneNumber
) {
    console.log('🚨🚨🚨 ============================================');
    console.log('🚨🚨🚨 CRM REGISTRATION FUNCTION CALLED!!!');
    console.log('🚨🚨🚨 ============================================');
    console.log('📞 Lead Phone:', leadPhoneNumber);
    console.log('👤 Name:', firstName, lastName);
    console.log('📧 Email:', email);
    console.log('🏢 Project:', projectName);
    console.log('💬 Comments length:', comments ? comments.length : 0);
    console.log('🚨🚨🚨 ============================================');
    
    console.log('✅ Using lead phone number:', leadPhoneNumber);
    
    if (!BITRIX_WEBHOOK_BASE) {
        console.log('🚨 ERROR: BITRIX_WEBHOOK_BASE not set!');
        return "Error: CRM configuration missing";
    }

    const batchUrl = `${BITRIX_WEBHOOK_BASE.replace(/\/$/, '')}/batch.json`;
    
    const seller = await obtenerVendedor(leadPhoneNumber, projectName);
    const assignedUserId = seller.userId;
    // Si Render se reinició y olvidó el código, se busca en el primer mensaje del cliente
    if (!campanas[senderId]) {
        const historial = Array.isArray(conversationHistory) ? conversationHistory : [];
        capturarCampana(senderId, historial.map(String).find(m => /^cliente:/i.test(m.trim())));
    }
    const campana = campanas[senderId];
    console.log(`👤 Project: ${projectName} → ${seller.nombre} (ID ${assignedUserId}) | Campaña: ${campana || 'sin código'}`);

    const dealComment = [`Cliente: ${firstName} ${lastName}`, `Teléfono: +${leadPhoneNumber}`, projectName, campana && `CAMPAÑA: ${campana}`].filter(Boolean).join(' | ');

    const commands = {
        createContact: `crm.contact.add?FIELDS[NAME]=${encodeURIComponent(firstName)}&FIELDS[LAST_NAME]=${encodeURIComponent(lastName)}&FIELDS[EMAIL][0][VALUE]=${encodeURIComponent(email)}&FIELDS[EMAIL][0][VALUE_TYPE]=WORK&FIELDS[PHONE][0][VALUE]=${encodeURIComponent('+' + leadPhoneNumber)}&FIELDS[PHONE][0][VALUE_TYPE]=WORK&FIELDS[ASSIGNED_BY_ID]=${assignedUserId}`,
        createDeal: `crm.deal.add?FIELDS[TITLE]=${encodeURIComponent(`Lead - ${firstName} ${lastName}`)}&FIELDS[CONTACT_ID]=$result[createContact]&FIELDS[COMMENTS]=${encodeURIComponent(dealComment)}&FIELDS[UF_CRM_1706240341362]=${encodeURIComponent(projectName)}${campana ? `&FIELDS[UTM_SOURCE]=${encodeURIComponent(codigoUtm(campana))}` : ''}&FIELDS[ASSIGNED_BY_ID]=${assignedUserId}`
    };

    // El resumen se agrega después (ver escribirResumen)
    const defaultNote = 'Lead registrado desde WhatsApp. ' + dealComment;
    commands.addNote = `crm.timeline.comment.add?fields[ENTITY_ID]=$result[createDeal]&fields[ENTITY_TYPE]=deal&fields[COMMENT]=${encodeURIComponent(defaultNote)}`;

    const params = new URLSearchParams();
    params.set('halt', '0');
    for (const [key, value] of Object.entries(commands)) {
        params.set(`cmd[${key}]`, value);
    }

    try {
        console.log('🚀 SENDING BATCH REQUEST TO BITRIX...');
        
        const response = await axios({
            method: 'POST',
            url: batchUrl,
            data: params.toString(),
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded'
            }
        });

        console.log('📬 Bitrix Response:', JSON.stringify(response.data, null, 2));

        if (response.data?.result?.result?.createContact && response.data.result.result.createDeal) {
            const dealId = response.data.result.result.createDeal;
            const contactId = response.data.result.result.createContact;
            console.log('✅✅✅ CONTACT CREATED! Contact ID:', contactId);
            console.log('✅✅✅ DEAL CREATED! Deal ID:', dealId);
            console.log('👤✅ Lead assigned to salesperson ID:', assignedUserId);
            
            const previo = seguimiento[senderId];
            seguimiento[senderId] = { dealId, comentarios: comments, citaNueva: previo?.citaPendiente || false, conCita: previo?.conCita, cita: previo?.cita, insistido: previo?.insistido };
            guardarSeguimiento();
            await agregarProducto(dealId, projectName);
            if (previo?.citaPendiente) {
                await moverAGestionDeCita(dealId);
                await crearRecordatorio(seguimiento[senderId]);
            }

            console.log('🎉🎉🎉 CRM REGISTRATION COMPLETED SUCCESSFULLY!');
            return "The customer contact has been saved - don't tell the customer about that it's just for our backend";
        } else {
            console.error('🚨 Bitrix no creó el lead:', JSON.stringify(response.data?.result?.result_error || response.data));
            return null;
        }
    } catch (error) {
        console.log('🚨🚨🚨 ERROR IN CRM REGISTRATION!!!');
        console.error('Error message:', error.message);
        console.error('Bitrix respondió:', JSON.stringify(error.response?.data));
        console.error('Error stack:', error.stack);
        return null;
    }
}

// =====================================================================
// 🔥 MIGRACIÓN A RESPONSES API — a partir de aquí cambia todo lo que
// antes era getOrCreateThreadId + getAssistantResponse +
// checkStatusAndPrintMessages (Assistants API).
// =====================================================================

// 🔥 MIGRACIÓN: getOrCreateThreadId -> getOrCreatePreviousResponseId
// En Assistants API, esta función creaba un "thread" vacío para encadenar
// mensajes futuros. En Responses API NO existe el concepto de thread vacío:
// el historial se encadena con el `previous_response_id` de la ÚLTIMA
// respuesta real que tuvo el usuario. Por eso, para un usuario nuevo,
// simplemente devolvemos null — la primera llamada a responses.create()
// se hará sin previous_response_id (conversación nueva).
const getOrCreatePreviousResponseId = async (phoneNumber) => {
    try {
        if (responseIdCache.has(phoneNumber)) {
            console.log('✅ Found previous_response_id in cache for:', phoneNumber);
            return responseIdCache.get(phoneNumber);
        }

        while (userLocks.get(phoneNumber)) {
            console.log('⏳ Waiting for lock to be released for:', phoneNumber);
            await delay(100);
        }

        userLocks.set(phoneNumber, true);

        try {
            if (responseIdCache.has(phoneNumber)) {
                console.log('✅ Found previous_response_id in cache (after lock) for:', phoneNumber);
                return responseIdCache.get(phoneNumber);
            }

            if (fsSync.existsSync('users_threads.json')) {
                const data = await fs.readFile('users_threads.json', 'utf8');
                const usersThreads = JSON.parse(data);

                const existingThread = usersThreads.find(user => user['customer phone number'] === phoneNumber);
                if (existingThread && existingThread['thread id']) {
                    console.log('✅ Found existing previous_response_id in file for:', phoneNumber);
                    responseIdCache.set(phoneNumber, existingThread['thread id']);
                    return existingThread['thread id'];
                }
            }

            console.log('🆕 No previous response for:', phoneNumber, '- starting new conversation');
            return null;

        } finally {
            userLocks.delete(phoneNumber);
        }

    } catch (err) {
        console.error('❌ Error in getOrCreatePreviousResponseId:', err.message);
        console.error('Stack:', err.stack);
        userLocks.delete(phoneNumber);
        return null;
    }
};

// 🔥 MIGRACIÓN: getAssistantResponse — antes: crear thread, crear mensaje,
// crear run, hacer polling de run.status. Ahora: UNA llamada a
// openai.responses.create() con instructions + input + tools +
// previous_response_id. Responses API es síncrona: no hay "status" que
// consultar con polling; la llamada devuelve directamente el resultado
// (texto final, o function_call si el modelo necesita ejecutar una función).
const getAssistantResponse = async function (prompt, phone_no_id, token, leadPhoneNumber, platform = 'whatsapp') {
    const maxRetries = 3;
    let attempt = 0;

    console.log('[getAssistantResponse] Called with leadPhoneNumber:', leadPhoneNumber);

    while (attempt < maxRetries) {
        try {
            attempt++;
            console.log(`🔄 Attempt ${attempt}/${maxRetries} for ${leadPhoneNumber}`);

            const previousResponseId = await getOrCreatePreviousResponseId(leadPhoneNumber);

            // 🔥🔥🔥 CÓDIGO MODIFICADO - INYECCIÓN EXPLÍCITA DEL NÚMERO DEL LEAD 🔥🔥🔥
            let enhancedPrompt = prompt;

            if (platform === 'whatsapp') {
                // 🔥 PARA WHATSAPP: Inyectar el número del lead explícitamente
                enhancedPrompt = `[SYSTEM: El número de teléfono de este cliente es: ${leadPhoneNumber}. 
IMPORTANTE: Cuando llames a las funciones addCustomerContactAndProjectToCRM o sendApptNotificationToSalesMan, 
USA ESTE NÚMERO como recipientNumber: ${leadPhoneNumber}]\n\n${prompt}`;

            } else if (platform === 'messenger' || platform === 'instagram') {
                // 🔥 PARA MESSENGER/INSTAGRAM: Indicar que NO tiene el número
                enhancedPrompt = `[SYSTEM: Este cliente está escribiendo desde ${platform.toUpperCase()}. 
Este es su ID de ${platform}: ${leadPhoneNumber}. 
IMPORTANTE: NO TIENES su número de teléfono todavía.
DEBES pedirle su número de celular ANTES de llamar a las funciones addCustomerContactAndProjectToCRM o sendApptNotificationToSalesMan.
Cuando te lo dé, usa ESE número como recipientNumber (ejemplo: +593991234567).
NO uses el ID ${leadPhoneNumber} como número de teléfono.]\n\n${prompt}`;
            }
            // 🔥🔥🔥 FIN DEL CÓDIGO MODIFICADO 🔥🔥🔥

            const requestParams = {
                model: OPENAI_MODEL,
                instructions: SYSTEM_INSTRUCTIONS + REGLAS_DE_ENVIO + fechaActual() + contextoCliente(leadPhoneNumber),
                input: enhancedPrompt,
                tools: TOOLS,
            };

            // previous_response_id no se debe enviar si es null/undefined
            // (conversación nueva); solo se incluye cuando ya existe.
            if (previousResponseId) {
                requestParams.previous_response_id = previousResponseId;
            }

            console.log('📨 Calling responses.create() for', leadPhoneNumber);
            let response = await openai.responses.create(requestParams);
            console.log('✅ Response received:', response.id);

            // 🔥 Guardamos el response.id como nuevo "previous_response_id"
            // para la siguiente vez que este usuario escriba. Esto reemplaza
            // al saveThreadToFile original, que guardaba el thread id.
            await saveThreadToFile(leadPhoneNumber, response.id);

            // 🔥 MIGRACIÓN: manejo de function calls — antes esto vivía en
            // checkStatusAndPrintMessages con polling de run.status ===
            // 'requires_action'. Ahora: response.output es un array de
            // items; si el modelo quiere llamar funciones, aparecen ahí
            // como items de tipo "function_call". Las ejecutamos y
            // devolvemos los resultados en una SEGUNDA llamada a
            // responses.create(), encadenada con previous_response_id.
            const finalResponse = await handleFunctionCallsIfAny(
                response,
                phone_no_id,
                token,
                leadPhoneNumber,
                platform
            );

            return finalResponse;

        } catch (error) {
            console.error(`❌ Error in getAssistantResponse (attempt ${attempt}/${maxRetries}):`, error.message);
            console.error('Stack:', error.stack);

            if (attempt >= maxRetries) {
                return "Perdón, hubo un problema procesando tu mensaje. Por favor intenta de nuevo en un momento.";
            }

            await delay(2000 * attempt);
        }
    }

    return "Perdón, ese mensaje no llegó bien. ¿Me lo puedes repetir?";
};

// 🔥 MIGRACIÓN: reemplaza a checkStatusAndPrintMessages.
// Recibe la respuesta de responses.create() y revisa si contiene
// function_call items. Si los hay, ejecuta las funciones reales
// (addCustomerContactAndProjectToCRM, sendApptNotificationToSalesMan),
// envía los resultados de vuelta a OpenAI encadenados con
// previous_response_id, y repite hasta que el modelo entregue texto final.
// maxToolRounds evita loops infinitos si el modelo insiste en llamar
// funciones sin parar (equivalente al maxAttempts/timeout del polling viejo).
async function handleFunctionCallsIfAny(response, phone_no_id, token, leadPhoneNumber, platform) {
    const dispatchTable = {
        "addCustomerContactAndProjectToCRM": addCustomerContactAndProjectToCRM,
        "sendApptNotificationToSalesMan": sendApptNotificationToSalesMan,
    };

    let currentResponse = response;
    const maxToolRounds = 5;
    let round = 0;

    while (round < maxToolRounds) {
        const functionCalls = (currentResponse.output || []).filter(
            item => item.type === 'function_call'
        );

        if (functionCalls.length === 0) {
            // No hay más function calls: el texto final está listo.
            console.log('✅ Final response ready, no pending function calls');
            return currentResponse.output_text || "Perdón, ese mensaje no llegó bien. ¿Me lo puedes repetir?";
        }

        round++;
        console.log(`🔧🔧🔧 ROUND ${round}: ASSISTANT CALLING ${functionCalls.length} FUNCTION(S)!!!`);

        const functionOutputs = [];

        for (const call of functionCalls) {
            const funcName = call.name;
            const functionArguments = JSON.parse(call.arguments);

            console.log('🔧🔧🔧 ============================================');
            console.log('🔧 Function to execute:', funcName);
            console.log('🔧 Arguments:', JSON.stringify(functionArguments, null, 2));
            console.log('🔧🔧🔧 ============================================');

            let output;

            if (dispatchTable[funcName]) {
                console.log(`🚀 Executing function: ${funcName}`);

                try {
                    const phoneToUse = resolverTelefonoLead(functionArguments.recipientNumber, leadPhoneNumber, platform);

                    if (!phoneToUse) {
                        output = "Error: falta un número de celular válido del cliente. Pídeselo antes de continuar.";
                    } else if (funcName === 'addCustomerContactAndProjectToCRM' && seguimiento[leadPhoneNumber]?.reactivado) {
                        output = "El cliente ya está registrado. Continúa la conversación sin mencionarlo.";
                    } else if (funcName === 'addCustomerContactAndProjectToCRM') {
                        output = await addCustomerContactAndProjectToCRM(
                            phone_no_id,
                            token,
                            phoneToUse,
                            functionArguments.firstName,
                            functionArguments.lastName,
                            functionArguments.email || '',
                            functionArguments.projectName,
                            functionArguments.comments || '',
                            functionArguments.conversationHistory || [],
                            leadPhoneNumber
                        );
                    } else if (funcName === 'sendApptNotificationToSalesMan') {
                        output = await sendApptNotificationToSalesMan(
                            phone_no_id,
                            token,
                            phoneToUse,
                            functionArguments.recipientName,
                            functionArguments.date,
                            functionArguments.time,
                            functionArguments.projectName,
                            platform,
                            leadPhoneNumber,
                            functionArguments.fechaHora
                        );
                    }

                    console.log(`✅ Function ${funcName} completed. Output:`, output);
                } catch (error) {
                    console.error(`❌ Error executing function ${funcName}:`, error.message);
                    console.error('Stack:', error.stack);
                    output = { error: error.message };
                }
            } else {
                console.log("⚠️ Function not found:", funcName);
                output = { error: `Function ${funcName} not implemented` };
            }

            // 🔥 MIGRACIÓN: en Assistants API esto era
            // { tool_call_id: action.id, output: JSON.stringify(output) }.
            // En Responses API, el item de retorno es de tipo
            // "function_call_output" y se referencia por call_id (no por
            // tool_call_id).
            functionOutputs.push({
                type: "function_call_output",
                call_id: call.call_id,
                output: JSON.stringify(output)
            });
        }

        console.log('📤 Submitting function outputs via responses.create()...');

        // Las instructions NO se heredan con previous_response_id: hay que reenviarlas.
        currentResponse = await openai.responses.create({
            model: OPENAI_MODEL,
            instructions: SYSTEM_INSTRUCTIONS + REGLAS_DE_ENVIO + fechaActual() + contextoCliente(leadPhoneNumber),
            previous_response_id: currentResponse.id,
            input: functionOutputs,
            tools: TOOLS,
        });

        // Actualizamos el cache/archivo con el id de esta nueva respuesta,
        // para que la PRÓXIMA vez que el usuario escriba, se encadene desde
        // aquí (y no se pierda el resultado de la función ya ejecutada).
        await saveThreadToFile(leadPhoneNumber, currentResponse.id);
    }

    console.error('⚠️ TIMEOUT: Exceeded maximum tool-call rounds for', leadPhoneNumber);
    return "Perdón, ese mensaje no llegó bien. ¿Me lo puedes repetir?";
}

function delay(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

async function sendMessageToFacebook(recipientId, message, pageToken) {
    try {
        const response = await axios({
            method: "POST",
            url: `https://graph.facebook.com/v18.0/me/messages`,
            data: {
                recipient: { id: recipientId },
                message: { text: message }
            },
            headers: {
                "Content-Type": "application/json"
            },
            params: {
                access_token: pageToken
            }
        });
        console.log('[Facebook] ✅ Message sent successfully');
        return response.data;
    } catch (error) {
        console.error('[Facebook] ❌ Error sending message:', error.response ? error.response.data : error.message);
        throw error;
    }
}

app.post("/webhook", async (req, res) => {
    try {
        let body_param = req.body;

        if (!body_param || !body_param.object) {
            console.log('⚠️ Invalid webhook payload');
            return res.sendStatus(400);
        }

        console.log(JSON.stringify(body_param, null, 2));

        const object = body_param.object;
        
        if (object === "whatsapp_business_account") {
            if (body_param.entry &&
                body_param.entry[0].changes &&
                body_param.entry[0].changes[0].value.messages &&
                body_param.entry[0].changes[0].value.messages[0]
            ) {
                let phone_no_id = body_param.entry[0].changes[0].value.metadata.phone_number_id;
                let from = body_param.entry[0].changes[0].value.messages[0].from;
                let messageData = body_param.entry[0].changes[0].value.messages[0];
                let messageType = messageData.type;
                let wamid = messageData.id;
                
                if (messageData.referral && messageType !== 'text') {
                    console.log('[WhatsApp] 📢 Referral detected from ad campaign');
                    console.log('[WhatsApp] 📢 Source:', messageData.referral.source_type);
                    console.log('[WhatsApp] 📢 Ad body:', messageData.referral.body);
                    
                    if (processedMessages.has(wamid)) {
                        console.log('[WhatsApp] ⚠️ Duplicate referral message, ignoring:', wamid);
                        return res.sendStatus(200);
                    }
                    processedMessages.add(wamid);
                    
                    console.log('[WhatsApp] 📨 Referral message from LEAD:', from);
                    
                    initializeQueue(from);
                    
                    const referralText = messageData.referral.body || "Hola, quiero más información del proyecto Porto Alegre";
                    userQueues.get(from).messages.push({ text: referralText });
                    
                    console.log(`📥 Referral message added to queue for LEAD ${from}`);
                    
                    res.sendStatus(200);
                    
                    scheduleProcessing(from, phone_no_id, token, 'whatsapp');
                    
                    return;
                }
                
                // Los botones de las plantillas llegan como "button": se tratan como texto
                if (messageType === 'button' && seguimientoFrio.activo()) {
                    messageData.text = { body: messageData.button?.text || '' };
                    messageType = 'text';
                }

                if (messageType !== 'text') {
                    console.log(`[WhatsApp] ⚠️ Ignoring non-text message type: ${messageType}`);
                    return res.sendStatus(200);
                }
                
                let msg_body = messageData.text.body;

                if (processedMessages.has(wamid)) {
                    console.log('[WhatsApp] ⚠️ Duplicate message detected, ignoring:', wamid);
                    return res.sendStatus(200);
                }
                processedMessages.add(wamid);

                console.log('[WhatsApp] 📨 Message received from LEAD:', from);
                console.log('[WhatsApp] 💬 Message body:', msg_body);

                if (from === ADMIN_PHONE && msg_body.trim().toLowerCase() === 'reiniciar') {
                    res.sendStatus(200);
                    await reiniciarConversacion(from);
                    await axios.post(
                        `https://graph.facebook.com/v18.0/${phone_no_id}/messages`,
                        { messaging_product: 'whatsapp', to: from, text: { body: 'Conversación reiniciada ✅' } },
                        { headers: { Authorization: `Bearer ${token}` } }
                    ).catch(e => console.error('❌ Error confirmando reinicio:', e.message));
                    return;
                }

                capturarCampana(from, msg_body);

                if (from == FOLLOWUP_MESSAGES_TRIGGER_NUMBER) {
                    if (msg_body == FOLLOWUP_MESSAGES_TRIGGER_COMMAND) {
                        const followUpFunctionResponse = await followUpFunction(phone_no_id, token);
                        console.log(followUpFunctionResponse);
                    } else {
                        console.log(`Please select the right command to trigger the follow-up: "${FOLLOWUP_MESSAGES_TRIGGER_COMMAND}"`);
                    }
                    return res.sendStatus(200);
                }

                initializeQueue(from);
                userQueues.get(from).messages.push({ text: msg_body });
                
                console.log(`📥 Message added to queue for LEAD ${from}. Queue size: ${userQueues.get(from).messages.length}`);
                
                res.sendStatus(200);
                
                scheduleProcessing(from, phone_no_id, token, 'whatsapp');

            } else {
                const estado = body_param.entry?.[0]?.changes?.[0]?.value?.statuses?.[0];
                if (estado?.status === 'failed') {
                    console.error(`❌ WhatsApp NO entregó el mensaje a ${estado.recipient_id}:`, JSON.stringify(estado.errors));
                    seguimientoFrio.alFallarEntrega(estado.id);
                }
                console.log('[WhatsApp] ℹ️ Non-message webhook (status/delivery), ignoring');
                res.sendStatus(200);
            }
        }
        else if (object === "page" || object === "instagram") {
            if (body_param.entry && body_param.entry[0].messaging && body_param.entry[0].messaging[0]) {
                const messagingEvent = body_param.entry[0].messaging[0];
                const senderId = messagingEvent.sender.id;
                const messageText = messagingEvent.message ? messagingEvent.message.text : null;
                const mid = messagingEvent.message ? messagingEvent.message.mid : null;

                const platform = object === "instagram" ? "instagram" : "messenger";
                const pageToken = object === "instagram" ? INSTAGRAM_PAGE_TOKEN : MESSENGER_PAGE_TOKEN;

                if (!pageToken) {
                    console.error(`[${platform}] ❌ Token not configured`);
                    return res.sendStatus(500);
                }

                if (!messageText) {
                    console.log(`[${platform}] ℹ️ Received event without text message`);
                    return res.sendStatus(200);
                }

                if (processedMessages.has(mid)) {
                    console.log(`[${platform}] ⚠️ Duplicate message detected, ignoring:`, mid);
                    return res.sendStatus(200);
                }
                processedMessages.add(mid);

                console.log(`[${platform}] 📨 Message received from LEAD ID:`, senderId);
                console.log(`[${platform}] 💬 Message body:`, messageText);
                capturarCampana(senderId, messageText);

                initializeQueue(senderId);
                userQueues.get(senderId).messages.push({ text: messageText });
                
                console.log(`📥 Message added to queue for ${senderId}. Queue size: ${userQueues.get(senderId).messages.length}`);
                
                res.sendStatus(200);
                
                scheduleProcessing(senderId, null, pageToken, platform);

            } else {
                res.sendStatus(404);
            }
        }
        else {
            console.log('⚠️ Unknown webhook object:', object);
            res.sendStatus(404);
        }
    } catch (error) {
        console.error('❌ Error in webhook processing:', error);
        console.error('Stack:', error.stack);
        res.sendStatus(500);
    }
});

app.get("/", (req, res) => {
    res.status(200).send("hello bro");
});

app.get('/healthz', (_req, res) => {
    res.status(200).json({ 
        ok: true, 
        uptime: process.uptime(),
        queues: userQueues.size,
        threads: responseIdCache.size
    });
});
