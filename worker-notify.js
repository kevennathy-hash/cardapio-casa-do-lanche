// Worker da Casa do Lanche: serve o site (assets estáticos) e o endpoint
// POST /notify, que dispara push OneSignal para os APKs.
//
// Como os aparelhos se identificam (tags do OneSignal, via ponte AndroidPush
// dos APKs): papel=cliente|admin|entregador e pedido_id=<id do pedido no
// Firestore> no aparelho do cliente. O envio filtra por essas tags.
//
// A chave REST do OneSignal é secreta e NÃO fica no código: o Worker lê do
// segredo ONESIGNAL_REST_KEY cadastrado no Cloudflare (veja o README).
// Sem o segredo, /notify responde 503 e o site continua normal.

// App ID público do OneSignal (não é segredo; vai também nos APKs).
const ONESIGNAL_APP_ID = "7b029df6-5a61-4512-bb5f-b09917ec1bba";
const ONESIGNAL_URL = "https://api.onesignal.com/notifications";
const MAX_BODY_BYTES = 1024;

const EVENTOS = new Set(["pedido_novo", "pedido_pronto", "status_cliente"]);
const STATUS_CLIENTE = new Set(["aceito", "pronto", "saiu", "entregue", "recusado"]);
const TIPOS = new Set(["entrega", "retirada"]);
// ID de documento do Firestore (alfanumérico) — aceita também _ e -, com teto.
const PEDIDO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NUMERO_RE = /^CL-\d{6}$/;

function jsonResponse(body, status, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...(extraHeaders || {}) },
  });
}

// Valida o corpo recebido. Só campos conhecidos e formatos fechados:
// nenhum texto livre do cliente entra no título/mensagem (montados aqui).
// Retorna {ok:true, dados} ou {ok:false, erro}.
export function validarEvento(body) {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return { ok: false, erro: "corpo_invalido" };

  const evento = body.evento;
  if (!EVENTOS.has(evento)) return { ok: false, erro: "evento_desconhecido" };

  const pedidoId = typeof body.pedidoId === "string" ? body.pedidoId.trim() : "";
  if (!PEDIDO_ID_RE.test(pedidoId)) return { ok: false, erro: "pedido_id_invalido" };

  // numero é opcional (pedidos antigos podem não ter), mas se vier tem que
  // ser exatamente #CL-XXXXXX sem o "#".
  let numero = "";
  if (body.numero !== undefined && body.numero !== null && body.numero !== "") {
    if (typeof body.numero !== "string" || !NUMERO_RE.test(body.numero.trim()))
      return { ok: false, erro: "numero_invalido" };
    numero = body.numero.trim();
  }

  let status = "";
  if (evento === "status_cliente") {
    if (!STATUS_CLIENTE.has(body.status)) return { ok: false, erro: "status_invalido" };
    status = body.status;
  }

  // tipo só serve para caprichar na mensagem (retirada x entrega); opcional.
  let tipo = "";
  if (body.tipo !== undefined && body.tipo !== null && body.tipo !== "") {
    if (!TIPOS.has(body.tipo)) return { ok: false, erro: "tipo_invalido" };
    tipo = body.tipo;
  }

  return { ok: true, dados: { evento, pedidoId, numero, status, tipo } };
}

// Monta título, mensagem e tag de destino a partir do evento validado.
export function montarAviso({ evento, pedidoId, numero, status, tipo }) {
  const ref = numero ? "#" + numero : "novo";
  const refCliente = numero ? "#" + numero : "";
  const comRef = (texto) => (refCliente ? texto.replace("{ref}", " " + refCliente) : texto.replace("{ref}", ""));

  if (evento === "pedido_novo") {
    return {
      tagKey: "papel",
      tagValue: "admin",
      titulo: "Pedido novo",
      mensagem: numero ? `Pedido ${ref} chegou!` : "Um pedido novo chegou!",
    };
  }
  if (evento === "pedido_pronto") {
    return {
      tagKey: "papel",
      tagValue: "entregador",
      titulo: "Pedido pronto para entrega",
      mensagem: numero ? `Pedido ${ref} está pronto para entrega.` : "Um pedido está pronto para entrega.",
    };
  }
  // status_cliente -> aparelho do cliente daquele pedido (tag pedido_id).
  const textos = {
    aceito: ["Pedido aceito", "Seu pedido{ref} foi aceito e já está sendo preparado."],
    pronto:
      tipo === "retirada"
        ? ["Pronto para retirada", "Seu pedido{ref} está pronto. Pode vir buscar!"]
        : ["Pedido pronto", "Seu pedido{ref} está pronto e aguardando o entregador."],
    saiu: ["Saiu para entrega", "O entregador já saiu com seu pedido{ref}. Prepare o dinheiro!"],
    entregue:
      tipo === "retirada"
        ? ["Pedido retirado", "Pedido{ref} retirado. Bom apetite!"]
        : ["Pedido entregue", "Seu pedido{ref} foi entregue. Bom apetite!"],
    recusado: [
      "Pedido recusado",
      "A loja não conseguiu aceitar seu pedido{ref}. Veja o motivo no cardápio ou fale no WhatsApp.",
    ],
  };
  const [titulo, mensagem] = textos[status];
  return { tagKey: "pedido_id", tagValue: pedidoId, titulo, mensagem: comRef(mensagem) };
}

// Payload da API do OneSignal (filtro por tag).
export function montarPayload(dados) {
  const aviso = montarAviso(dados);
  return {
    app_id: ONESIGNAL_APP_ID,
    filters: [{ field: "tag", key: aviso.tagKey, relation: "=", value: aviso.tagValue }],
    headings: { en: aviso.titulo, pt: aviso.titulo },
    contents: { en: aviso.mensagem, pt: aviso.mensagem },
    data: {
      evento: dados.evento,
      pedidoId: dados.pedidoId,
      numero: dados.numero,
      ...(dados.status ? { status: dados.status } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Push automático por horário (Cron Trigger a cada 5 min, ver wrangler.toml).
//
// O cron roda o dia todo; quem decide se é hora de avisar é este código, pelo
// relógio de São Paulo e pela config real da loja no Firestore
// (cardapio_produtos/config-loja, leitura pública): dias de trabalho,
// abertura/fechamento editáveis no Admin e pausas. Avisos para papel=cliente:
// abertura, 30 min antes de fechar e fechamento.
//
// Sem duplicar: cada aviso só sai na janela de 5 minutos que começa no
// horário do evento ([horário, horário+5min)) — exatamente um disparo do
// cron cai nessa janela por dia. Se o cron atrasar além da janela, o aviso
// daquele dia é pulado (melhor pular do que avisar atrasado/duplicado).
// ---------------------------------------------------------------------------

const FIRESTORE_CONFIG_URL =
  "https://firestore.googleapis.com/v1/projects/gen-lang-client-0007053652" +
  "/databases/ai-studio-44c20e01-5845-4ebe-9b23-879498db07e2" +
  "/documents/cardapio_produtos/config-loja";

const CONFIG_PADRAO = {
  storeName: "Casa do Lanche",
  openDays: [0, 4, 5, 6], // dom, qui, sex, sáb
  openTime: "18:00",
  closeTime: "22:00",
  paused: false,
  pausedDates: [],
};

const DAY_NAMES = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];

// "HH:MM" -> minutos do dia; inválido -> null.
export function horaParaMins(hora) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hora || "").trim());
  if (!m) return null;
  const mins = Number(m[1]) * 60 + Number(m[2]);
  return mins >= 0 && mins < 24 * 60 ? mins : null;
}

function fmtHora(hora) {
  const mins = horaParaMins(hora);
  if (mins === null) return String(hora || "");
  const h = String(Math.floor(mins / 60)).padStart(2, "0");
  const mm = String(mins % 60).padStart(2, "0");
  return `${h}:${mm}`;
}

// Partes da data/hora em America/Sao_Paulo (UTC-3, sem horário de verão).
export function partesSaoPaulo(date) {
  const parts = {};
  new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    weekday: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .formatToParts(date)
    .forEach((p) => {
      parts[p.type] = p.value;
    });
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const y = Number(parts.year);
  const mo = Number(parts.month);
  const d = Number(parts.day);
  return {
    day: weekdays[parts.weekday],
    mins: (Number(parts.hour) % 24) * 60 + Number(parts.minute),
    y,
    m: mo,
    d,
    dataISO: `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
  };
}

// Converte os campos do documento REST do Firestore para a config simples,
// caindo nos padrões campo a campo quando algo falta/está inválido.
export function parseConfigLoja(fields) {
  const f = fields || {};
  const str = (v) => (v && typeof v.stringValue === "string" ? v.stringValue : null);
  const arr = (v) =>
    v && v.arrayValue && Array.isArray(v.arrayValue.values) ? v.arrayValue.values : null;

  const openDaysRaw = arr(f.openDays);
  const openDays = openDaysRaw
    ? openDaysRaw
        .map((v) => Number(v && v.integerValue))
        .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
    : null;
  const pausedDatesRaw = arr(f.pausedDates);
  const pausedDates = pausedDatesRaw
    ? pausedDatesRaw.map((v) => str(v)).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s || ""))
    : [];

  return {
    storeName: str(f.storeName) || CONFIG_PADRAO.storeName,
    openDays: openDays && openDays.length ? [...new Set(openDays)] : [...CONFIG_PADRAO.openDays],
    openTime: horaParaMins(str(f.openTime)) !== null ? str(f.openTime) : CONFIG_PADRAO.openTime,
    closeTime: horaParaMins(str(f.closeTime)) !== null ? str(f.closeTime) : CONFIG_PADRAO.closeTime,
    paused: !!(f.paused && f.paused.booleanValue === true),
    pausedDates,
  };
}

// Próxima abertura a partir de amanhã (para a mensagem de fechamento).
// Retorna texto tipo "quinta às 18:00" ou null (pausa imediata/sem dias).
export function proximaAbertura(config, agora) {
  if (config.paused || !config.openDays.length) return null;
  for (let off = 1; off <= 14; off++) {
    const dt = new Date(Date.UTC(agora.y, agora.m - 1, agora.d + off));
    const day = dt.getUTCDay();
    if (!config.openDays.includes(day)) continue;
    const iso = dt.toISOString().slice(0, 10);
    if (config.pausedDates.includes(iso)) continue;
    const quando = off === 1 ? "amanhã" : DAY_NAMES[day];
    return `${quando} às ${fmtHora(config.openTime)}`;
  }
  return null;
}

// Decide quais avisos de horário disparam agora (0 ou 1). Pura/testável:
// recebe a config e as partes de São Paulo do instante do cron.
export function decidirAvisosHorario(config, agora) {
  const openMins = horaParaMins(config.openTime);
  const closeMins = horaParaMins(config.closeTime);
  if (openMins === null || closeMins === null || closeMins <= openMins) return [];
  if (config.paused) return [];
  if (!config.openDays.includes(agora.day)) return [];
  if (config.pausedDates.includes(agora.dataISO)) return [];

  const JANELA = 5; // minutos; um único disparo do cron cai nela
  const naJanela = (eventoMins) => agora.mins >= eventoMins && agora.mins < eventoMins + JANELA;

  if (naJanela(openMins)) return ["abertura"];
  // "Quase fechando" só faz sentido se a loja fica aberta mais de 30 min.
  if (closeMins - openMins > 30 && naJanela(closeMins - 30)) return ["quase_fechando"];
  if (naJanela(closeMins)) return ["fechamento"];
  return [];
}

export function montarAvisoHorario(tipo, config, agora) {
  const nome = config.storeName || CONFIG_PADRAO.storeName;
  if (tipo === "abertura")
    return {
      titulo: `${nome} está aberta! 🍔`,
      mensagem: `A ${nome} está aberta! 🍔 Faça seu pedido.`,
    };
  if (tipo === "quase_fechando")
    return {
      titulo: `${nome} está quase fechando! ⏰`,
      mensagem: `A ${nome} está quase fechando! ⏰ Últimos pedidos até as ${fmtHora(config.closeTime)}.`,
    };
  const proxima = proximaAbertura(config, agora);
  return {
    titulo: `${nome} fechou por hoje 🌙`,
    mensagem:
      `A ${nome} fechou por hoje. 🌙 Obrigado e até a próxima!` +
      (proxima ? ` Voltamos ${proxima}.` : ""),
  };
}

export function montarPayloadHorario(tipo, config, agora) {
  const aviso = montarAvisoHorario(tipo, config, agora);
  return {
    app_id: ONESIGNAL_APP_ID,
    filters: [{ field: "tag", key: "papel", relation: "=", value: "cliente" }],
    headings: { en: aviso.titulo, pt: aviso.titulo },
    contents: { en: aviso.mensagem, pt: aviso.mensagem },
    data: { evento: "horario_loja", tipo },
  };
}

// Envia um payload ao OneSignal com o segredo do ambiente.
// Retorna {ok} sem lançar; sem segredo, ok=false e nada quebra.
async function enviarPush(payload, env) {
  const restKey = env && env.ONESIGNAL_REST_KEY;
  if (!restKey) return { ok: false, erro: "push_nao_configurado" };
  let upstream;
  try {
    upstream = await fetch(ONESIGNAL_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Key ${restKey}`,
      },
      body: JSON.stringify(payload),
    });
  } catch {
    return { ok: false, erro: "onesignal_indisponivel" };
  }
  if (!upstream.ok) return { ok: false, erro: "onesignal_recusou", status: upstream.status };
  let result = {};
  try {
    result = await upstream.json();
  } catch {
    result = {};
  }
  return { ok: true, recipients: result.recipients ?? null };
}

// Lê a config da loja. Documento ausente (404) -> padrões; erro de rede/
// servidor -> null (não envia nada neste ciclo, tenta no próximo).
async function lerConfigLoja() {
  let resp;
  try {
    resp = await fetch(FIRESTORE_CONFIG_URL);
  } catch {
    return null;
  }
  if (resp.status === 404) return { ...CONFIG_PADRAO };
  if (!resp.ok) return null;
  try {
    const doc = await resp.json();
    return parseConfigLoja(doc.fields);
  } catch {
    return null;
  }
}

async function handleScheduled(event, env) {
  const agora = partesSaoPaulo(new Date(event.scheduledTime || Date.now()));
  const config = await lerConfigLoja();
  if (!config) {
    console.log("push horario: config indisponivel, nada enviado");
    return;
  }
  const tipos = decidirAvisosHorario(config, agora);
  for (const tipo of tipos) {
    const r = await enviarPush(montarPayloadHorario(tipo, config, agora), env);
    console.log(`push horario ${tipo}:`, JSON.stringify(r));
  }
}

async function handleNotify(request, env) {
  if (request.method !== "POST")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405, { Allow: "POST" });

  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_BODY_BYTES)
    return jsonResponse({ ok: false, erro: "corpo_muito_grande" }, 413);

  let raw;
  try {
    raw = await request.text();
  } catch {
    return jsonResponse({ ok: false, erro: "corpo_invalido" }, 400);
  }
  if (raw.length > MAX_BODY_BYTES)
    return jsonResponse({ ok: false, erro: "corpo_muito_grande" }, 413);

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return jsonResponse({ ok: false, erro: "json_invalido" }, 400);
  }

  const validacao = validarEvento(body);
  if (!validacao.ok) return jsonResponse({ ok: false, erro: validacao.erro }, 400);

  // Sem o segredo cadastrado no Cloudflare: push desligado, site intacto.
  const envio = await enviarPush(montarPayload(validacao.dados), env);
  if (!envio.ok) {
    const status = envio.erro === "push_nao_configurado" ? 503 : 502;
    return jsonResponse(
      { ok: false, erro: envio.erro, ...(envio.status ? { status: envio.status } : {}) },
      status
    );
  }
  return jsonResponse(
    { ok: true, evento: validacao.dados.evento, recipients: envio.recipients },
    200
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/notify") return handleNotify(request, env);
    // Todo o resto (páginas, manifest, sw.js, APKs) continua como asset
    // estático, servido exatamente como antes.
    if (env && env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  },
  // Cron Trigger (wrangler.toml): push automático de abertura/quase
  // fechando/fechamento para os clientes, conforme a config da loja.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(event, env));
  },
};
