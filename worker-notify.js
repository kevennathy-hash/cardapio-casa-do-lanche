// Worker da Casa do Lanche: serve o site (assets estáticos), o endpoint
// POST /notify (push OneSignal para os APKs) e os endpoints /pix/*
// (pagamento Pix via Mercado Pago: criar cobrança, webhook e status).
//
// Como os aparelhos se identificam (tags do OneSignal, via ponte AndroidPush
// dos APKs): papel=cliente|admin|entregador e pedido_id=<id do pedido no
// Firestore> no aparelho do cliente. O envio filtra por essas tags.
//
// A chave REST do OneSignal é secreta e NÃO fica no código: o Worker lê do
// segredo ONESIGNAL_REST_KEY cadastrado no Cloudflare (veja o README).
// Sem o segredo, /notify responde 503 e o site continua normal.
//
// Pix: os segredos MERCADO_PAGO_ACCESS_TOKEN e FIREBASE_SERVICE_ACCOUNT_JSON
// (JSON da conta de serviço do Firebase) também vivem só no ambiente do
// Cloudflare. Sem eles, /pix/criar responde 503 pix_nao_configurado,
// /pix/config diz pixDisponivel=false e o resto do site continua normal.

// App ID público do OneSignal (não é segredo; vai também nos APKs).
const ONESIGNAL_APP_ID = "7b029df6-5a61-4512-bb5f-b09917ec1bba";
const ONESIGNAL_URL = "https://api.onesignal.com/notifications";
// Canal urgente (heads-up): os APKs criam este canal NO CÓDIGO com
// importância alta, som e vibração na abertura. Na API do OneSignal, canal
// criado no app vai em existing_android_channel_id; android_channel_id é só
// para canal criado no painel do OneSignal (UUID) — mandar o id do app
// nesse campo faz o OneSignal recusar o envio inteiro.
const ANDROID_CHANNEL_ID = "casa_do_lanche_urgente";
// Deep link: tocar na notificação leva à página correspondente. O destino
// vai em data.destinoUrl e os APKs tratam o clique (OneSignal) abrindo a
// WebView nessa URL; a página lê ?destino=&pedidoId= e navega para a
// aba/pedido/chat certo. Sem campo "url" no payload (abriria o navegador).
const SITE_URL = "https://cardapio-casa-do-lanche.kevennathy.workers.dev";
export function destinoUrl(papel, evento, pedidoId) {
  const chat = evento === "chat_mensagem";
  const q = "?destino=" + (chat ? "chat" : papel === "cliente" ? "pedido"
    : papel === "admin" ? "pedidos" : "entregas") +
    (pedidoId ? "&pedidoId=" + encodeURIComponent(pedidoId) : "");
  return SITE_URL + (papel === "admin" ? "/admin.html"
    : papel === "entregador" ? "/entregador.html" : "/") + q;
}
const MAX_BODY_BYTES = 1024;

const EVENTOS = new Set(["pedido_novo", "pedido_pronto", "status_cliente", "chat_mensagem"]);
const AUTORES_CHAT = new Set(["cliente", "admin", "entregador"]);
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

  // chat_mensagem: quem escreveu (o conteúdo da mensagem NUNCA vem aqui —
  // o push só avisa que há mensagem nova, sem expor o texto).
  let autor = "";
  if (evento === "chat_mensagem") {
    if (!AUTORES_CHAT.has(body.autor)) return { ok: false, erro: "autor_invalido" };
    autor = body.autor;
  }

  // tipo só serve para caprichar na mensagem (retirada x entrega); opcional.
  let tipo = "";
  if (body.tipo !== undefined && body.tipo !== null && body.tipo !== "") {
    if (!TIPOS.has(body.tipo)) return { ok: false, erro: "tipo_invalido" };
    tipo = body.tipo;
  }

  return { ok: true, dados: { evento, pedidoId, numero, status, tipo, autor } };
}

// Monta título, mensagem e tag de destino a partir do evento validado.
// Retorna um aviso {tagKey, tagValue, titulo, mensagem} — ou, no
// chat_mensagem, uma LISTA de avisos (um por papel destinatário).
export function montarAviso({ evento, pedidoId, numero, status, tipo, autor }) {
  const ref = numero ? "#" + numero : "novo";
  const refCliente = numero ? "#" + numero : "";
  const comRef = (texto) => (refCliente ? texto.replace("{ref}", " " + refCliente) : texto.replace("{ref}", ""));

  if (evento === "pedido_novo") {
    return {
      tagKey: "papel",
      tagValue: "admin",
      papelDestino: "admin",
      titulo: "Pedido novo",
      mensagem: numero ? `Pedido ${ref} chegou!` : "Um pedido novo chegou!",
    };
  }
  if (evento === "pedido_pronto") {
    return {
      tagKey: "papel",
      tagValue: "entregador",
      papelDestino: "entregador",
      titulo: "Pedido pronto para entrega",
      mensagem: numero ? `Pedido ${ref} está pronto para entrega.` : "Um pedido está pronto para entrega.",
    };
  }
  // pagamento_confirmado é evento INTERNO (só o webhook/status do Pix dispara,
  // depois de confirmar o pagamento no Mercado Pago). Ele NÃO entra em
  // EVENTOS, então o /notify público continua recusando esse evento.
  if (evento === "pagamento_confirmado") {
    return {
      tagKey: "pedido_id",
      tagValue: pedidoId,
      papelDestino: "cliente",
      titulo: "Pagamento confirmado ✅",
      mensagem: comRef("Seu pedido{ref} foi pago no Pix e já caiu na loja."),
    };
  }
  if (evento === "chat_mensagem") {
    // Um aviso por papel destinatário: quem escreveu não recebe.
    // Cliente é alcançado pela tag pedido_id; admin/entregador pela tag papel.
    const quem = { cliente: "O cliente", admin: "A loja", entregador: "O entregador" }[autor] || "Alguém";
    const titulo = "💬 Nova mensagem";
    const mensagem = numero
      ? `${quem} enviou uma mensagem no pedido ${ref}.`
      : `${quem} enviou uma mensagem sobre o pedido.`;
    const destinos = [];
    if (autor !== "cliente")
      destinos.push({ tagKey: "pedido_id", tagValue: pedidoId, papelDestino: "cliente" });
    if (autor !== "admin")
      destinos.push({ tagKey: "papel", tagValue: "admin", papelDestino: "admin" });
    if (autor !== "entregador")
      destinos.push({ tagKey: "papel", tagValue: "entregador", papelDestino: "entregador" });
    return destinos.map((d) => ({ ...d, titulo, mensagem }));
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
  return { tagKey: "pedido_id", tagValue: pedidoId, papelDestino: "cliente",
    titulo, mensagem: comRef(mensagem) };
}

// Payloads da API do OneSignal (filtro por tag): 1 para os eventos de
// pedido, 2 para chat_mensagem (os outros dois papéis).
export function montarPayloads(dados) {
  const avisos = montarAviso(dados);
  return (Array.isArray(avisos) ? avisos : [avisos]).map((aviso) => ({
    app_id: ONESIGNAL_APP_ID,
    existing_android_channel_id: ANDROID_CHANNEL_ID,
    priority: 10,
    // Cliente: tag única pedido_id (legado) OU tag por pedido
    // pedido_<id>=1 (vários pedidos em andamento no mesmo aparelho).
    filters: aviso.tagKey === "pedido_id"
      ? [{ field: "tag", key: "pedido_id", relation: "=", value: aviso.tagValue },
         { operator: "OR" },
         { field: "tag", key: "pedido_" + aviso.tagValue, relation: "=", value: "1" }]
      : [{ field: "tag", key: aviso.tagKey, relation: "=", value: aviso.tagValue }],
    headings: { en: aviso.titulo, pt: aviso.titulo },
    contents: { en: aviso.mensagem, pt: aviso.mensagem },
    data: {
      evento: dados.evento,
      destinoUrl: destinoUrl(aviso.papelDestino || "cliente", dados.evento, dados.pedidoId),
      pedidoId: dados.pedidoId,
      numero: dados.numero,
      ...(dados.status ? { status: dados.status } : {}),
      ...(dados.autor ? { autor: dados.autor } : {}),
    },
  }));
}

export function montarPayload(dados) {
  return montarPayloads(dados)[0];
}

// ---------------------------------------------------------------------------
// Pix via Mercado Pago.
//
// Fluxo: o cliente cria o pedido no Firestore com status
// "aguardando_pagamento" (oculto do Admin), pagamento "pix", total em
// CENTAVOS, emailCliente e criadoEmMs, e chama POST /pix/criar. O Worker
// cria a cobrança Pix no Mercado Pago e devolve o QR. A confirmação NUNCA
// vem do corpo do webhook: o Worker sempre consulta o pagamento na API do
// Mercado Pago com o token secreto. Pagamento aprovado -> pedido vira
// "aguardando" (aparece no Admin) + push pedido_novo (admin) e
// pagamento_confirmado (cliente). Sem pagamento em 15 min -> "cancelado"
// (pagamentoStatus "expirado"); se o Pix cair depois disso, o pedido volta
// para "aguardando" do mesmo jeito — dinheiro recebido não se perde.
//
// Segredos (só via env do Cloudflare, nunca no código):
//   MERCADO_PAGO_ACCESS_TOKEN        token da conta Mercado Pago da loja
//   FIREBASE_SERVICE_ACCOUNT_JSON    JSON da conta de serviço do Firebase
//                                    (escrita autenticada no Firestore)
// ---------------------------------------------------------------------------

const FIRESTORE_PROJECT_ID = "gen-lang-client-0007053652";
const FIRESTORE_DATABASE_ID = "ai-studio-44c20e01-5845-4ebe-9b23-879498db07e2";
const FIRESTORE_DOCUMENTS_URL =
  `https://firestore.googleapis.com/v1/projects/${FIRESTORE_PROJECT_ID}` +
  `/databases/${FIRESTORE_DATABASE_ID}/documents`;
const MERCADO_PAGO_ORDERS_URL = "https://api.mercadopago.com/v1/orders";
// Legado: cobranças criadas antes da migração (id numérico) ainda podem ser
// consultadas; cobranças novas são sempre Orders (id ORD...).
const MERCADO_PAGO_PAYMENTS_URL = "https://api.mercadopago.com/v1/payments";
// Prazo que o APP impõe ao cliente: 15 min a partir da criação do pedido.
const PIX_EXPIRACAO_APP_MS = 15 * 60 * 1000;
// Na Orders API pedimos expiration_time de 30 min (PT30M) para dar margem
// ao resgate de pagamento atrasado. Quem manda é o prazo de 15 min daqui: vencido ele, o
// pedido é cancelado mesmo com a cobrança ainda aberta no MP (e se o cliente
// pagar mesmo assim, o webhook/status resgata o pedido para "aguardando").
const PIX_EXPIRACAO_MP = "PT30M";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// ID da cobrança: ORD... na Orders API (numérico só em cobrança legada).
const PAGAMENTO_ID_RE = /^(?:ORD[A-Za-z0-9]{10,60}|[0-9]{1,20})$/;

// --- Firestore REST: parse/encode de valores -------------------------------

// Converte um valor REST do Firestore para JS: string/integer/double/
// boolean/timestamp(->Date)/null/array/map. Tipos raros (reference, geo,
// bytes) viram o valor cru — não são regravados por este Worker.
export function parseValorFirestore(valor) {
  if (!valor || typeof valor !== "object") return null;
  if ("stringValue" in valor) return valor.stringValue;
  if ("integerValue" in valor) return Number(valor.integerValue);
  if ("doubleValue" in valor) return Number(valor.doubleValue);
  if ("booleanValue" in valor) return valor.booleanValue === true;
  if ("timestampValue" in valor) {
    const d = new Date(valor.timestampValue);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if ("nullValue" in valor) return null;
  if ("arrayValue" in valor)
    return ((valor.arrayValue && valor.arrayValue.values) || []).map(parseValorFirestore);
  if ("mapValue" in valor) return parseCamposFirestore(valor.mapValue && valor.mapValue.fields);
  if ("referenceValue" in valor) return valor.referenceValue;
  if ("geoPointValue" in valor)
    return {
      latitude: Number(valor.geoPointValue.latitude || 0),
      longitude: Number(valor.geoPointValue.longitude || 0),
    };
  if ("bytesValue" in valor) return valor.bytesValue;
  return null;
}

export function parseCamposFirestore(fields) {
  const out = {};
  for (const [chave, valor] of Object.entries(fields || {}))
    out[chave] = parseValorFirestore(valor);
  return out;
}

// Documento REST -> {id, dados}. null se não for um documento.
export function parseDocumentoFirestore(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const nome = typeof doc.name === "string" ? doc.name : "";
  return { id: nome ? nome.split("/").pop() : "", dados: parseCamposFirestore(doc.fields) };
}

// JS -> valor REST do Firestore (inverso do parse acima).
export function codificarValorFirestore(valor) {
  if (valor === null || valor === undefined) return { nullValue: null };
  if (valor instanceof Date) return { timestampValue: valor.toISOString() };
  if (typeof valor === "boolean") return { booleanValue: valor };
  if (typeof valor === "string") return { stringValue: valor };
  if (typeof valor === "number") {
    if (!Number.isFinite(valor)) return { nullValue: null };
    return Number.isInteger(valor)
      ? { integerValue: String(valor) }
      : { doubleValue: valor };
  }
  if (Array.isArray(valor))
    return { arrayValue: { values: valor.map(codificarValorFirestore) } };
  if (typeof valor === "object")
    return { mapValue: { fields: codificarCamposFirestore(valor) } };
  return { nullValue: null };
}

export function codificarCamposFirestore(dados) {
  const out = {};
  for (const [chave, valor] of Object.entries(dados || {}))
    if (valor !== undefined) out[chave] = codificarValorFirestore(valor);
  return out;
}

// --- Regras puras do Pix (testáveis sem rede) -------------------------------

export function emailValido(email) {
  return typeof email === "string" && email.trim().length <= 254 && EMAIL_RE.test(email.trim());
}

// O cliente grava emailCliente; "email" é aceito como reserva.
export function resolverEmailCliente(pedido) {
  const email = pedido && (pedido.emailCliente || pedido.email);
  return typeof email === "string" ? email.trim() : "";
}

function numeroValido(numero) {
  return typeof numero === "string" && NUMERO_RE.test(numero.trim()) ? numero.trim() : "";
}

// Instante de criação do pedido em ms (criadoEmMs, ou criadoEm, ou derivado
// do pixExpiraEmMs já salvo). null quando não dá para saber.
function criadoEmMsDoPedido(pedido) {
  if (!pedido) return null;
  if (Number.isFinite(pedido.criadoEmMs) && pedido.criadoEmMs > 0) return pedido.criadoEmMs;
  const criadoEm = pedido.criadoEm;
  if (criadoEm instanceof Date && !Number.isNaN(criadoEm.getTime())) return criadoEm.getTime();
  if (typeof criadoEm === "string") {
    const t = Date.parse(criadoEm);
    if (!Number.isNaN(t)) return t;
  }
  if (Number.isFinite(pedido.pixExpiraEmMs) && pedido.pixExpiraEmMs > 0)
    return pedido.pixExpiraEmMs - PIX_EXPIRACAO_APP_MS;
  return null;
}

// Decisão de expiração: 15 min a partir da criação do pedido.
export function decidirExpiracaoPix(pedido, agoraMs = Date.now()) {
  const criadoEmMs = criadoEmMsDoPedido(pedido);
  const expiraEmMs =
    criadoEmMs !== null
      ? criadoEmMs + PIX_EXPIRACAO_APP_MS
      : Number.isFinite(pedido && pedido.pixExpiraEmMs)
        ? pedido.pixExpiraEmMs
        : null;
  return { expiraEmMs, expirado: expiraEmMs !== null && agoraMs >= expiraEmMs };
}

// Valor pago (reais, no MP) confere com o total do pedido (centavos)?
// Tolerância de 1 centavo para arredondamento de ponto flutuante.
export function validarValorPagamento(totalCentavos, valorMercadoPago) {
  if (!Number.isFinite(totalCentavos) || totalCentavos <= 0) return false;
  if (!Number.isFinite(valorMercadoPago) || valorMercadoPago <= 0) return false;
  return Math.abs(Math.round(valorMercadoPago * 100) - Math.round(totalCentavos)) <= 1;
}

// Chave de idempotência determinística por pedido: repetir o /pix/criar
// (timeout, toque duplo) não gera uma segunda cobrança no Mercado Pago.
export function chaveIdempotenciaPix(pedidoId) {
  return `casa-do-lanche-pix-${pedidoId}`;
}

// Payload de criação da order Pix na Orders API (Checkout Transparente).
// Sem notification_url: na Orders API o webhook é configurado uma vez no
// painel da aplicação, evento "Order (Mercado Pago)".
export function montarPayloadPixMercadoPago({ pedidoId, pedido }) {
  const numero = numeroValido(pedido && pedido.numero);
  const nome = typeof (pedido && pedido.nome) === "string" ? pedido.nome.trim() : "";
  // total está em centavos; a Orders API quer string em reais com 2 casas.
  const valor = (Math.round(pedido.total) / 100).toFixed(2);
  return {
    type: "online",
    external_reference: pedidoId,
    total_amount: valor,
    description: numero ? `Casa do Lanche #${numero}` : `Casa do Lanche pedido ${pedidoId}`,
    expiration_time: PIX_EXPIRACAO_MP,
    payer: {
      email: resolverEmailCliente(pedido),
      first_name: (nome.split(/\s+/)[0] || "Cliente").slice(0, 50),
    },
    transactions: {
      payments: [
        {
          amount: valor,
          payment_method: { id: "pix", type: "bank_transfer" },
        },
      ],
    },
  };
}

// QR Pix dentro da resposta do Mercado Pago (nulls quando ausente).
// Orders API: transactions.payments[0].payment_method.{qr_code,...}.
// Legado Payments API: point_of_interaction.transaction_data.
export function extrairQrPix(pagamento) {
  const transacao =
    pagamento && pagamento.transactions && Array.isArray(pagamento.transactions.payments)
      ? pagamento.transactions.payments[0]
      : null;
  const dados =
    (transacao && transacao.payment_method) ||
    (pagamento &&
      pagamento.point_of_interaction &&
      pagamento.point_of_interaction.transaction_data) ||
    {};
  return {
    qrCode: typeof dados.qr_code === "string" && dados.qr_code ? dados.qr_code : null,
    qrCodeBase64:
      typeof dados.qr_code_base64 === "string" && dados.qr_code_base64
        ? dados.qr_code_base64
        : null,
    ticketUrl: typeof dados.ticket_url === "string" && dados.ticket_url ? dados.ticket_url : null,
  };
}

// Normaliza uma order da Orders API para o formato interno de "pagamento"
// que decidirSincronizacaoPix já entende (status aprovado/pendente/etc.).
export function normalizarOrderMercadoPago(order) {
  const o = order && typeof order === "object" ? order : {};
  const transacao =
    o.transactions && Array.isArray(o.transactions.payments) ? o.transactions.payments[0] : null;
  const statusOrder = typeof o.status === "string" ? o.status : "";
  const detalhe = typeof o.status_detail === "string" ? o.status_detail : "";
  let status = "pending";
  if (statusOrder === "processed") status = "approved";
  else if (statusOrder === "failed") status = "rejected";
  else if (statusOrder === "canceled" || statusOrder === "cancelled" || detalhe === "expired")
    status = "cancelled";
  else if (statusOrder === "refunded" || detalhe === "refunded" || detalhe === "partially_refunded")
    status = "refunded";
  else if (["action_required", "processing", "created", "pending", "in_process"].includes(statusOrder))
    status = "pending";
  const valorBruto =
    o.total_amount !== undefined && o.total_amount !== null
      ? o.total_amount
      : transacao && transacao.amount;
  return {
    ...o,
    id: o.id,
    status,
    status_detail: detalhe,
    payment_method_id:
      (transacao && transacao.payment_method && transacao.payment_method.id) || "",
    transaction_amount: Number(valorBruto),
    external_reference: o.external_reference,
  };
}

// Extrai tipo + id do pagamento de um webhook do MP, em qualquer formato:
// corpo {type:"payment", data:{id}}, {topic:"payment", id}, ou query
// ?data.id=...&type=payment / ?id=...&topic=payment. O corpo NÃO é confiável:
// isto só diz QUAL pagamento consultar na API.
export function extrairEventoWebhookPix(body, searchParams) {
  const corpo = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const query = searchParams || new URLSearchParams();
  const tipoBruto =
    corpo.type || corpo.topic || query.get("type") || query.get("topic") || "";
  const acao = typeof corpo.action === "string" ? corpo.action : "";
  const idBruto =
    (corpo.data && corpo.data.id !== undefined && corpo.data.id !== null
      ? corpo.data.id
      : undefined) ??
    corpo.id ??
    query.get("data.id") ??
    query.get("id");
  const pagamentoId =
    idBruto !== undefined && idBruto !== null && PAGAMENTO_ID_RE.test(String(idBruto).trim())
      ? String(idBruto).trim()
      : "";
  return {
    tipo: typeof tipoBruto === "string" ? tipoBruto : "",
    acao,
    pagamentoId,
  };
}

// Novo historico com a entrada no fim (leia-e-regrave via REST; o pedido é
// pequeno e só este Worker escreve nessas transições).
export function anexarHistorico(pedido, entrada) {
  const atual =
    pedido && Array.isArray(pedido.historico)
      ? pedido.historico.filter((i) => i && typeof i === "object" && !Array.isArray(i))
      : [];
  return [...atual, entrada];
}

// Atualizações para expirar um pedido aguardando_pagamento vencido.
export function atualizacoesExpiracaoPix(pedido, agoraMs = Date.now()) {
  if (!pedido || pedido.status !== "aguardando_pagamento") return null;
  return {
    status: "cancelado",
    pagamentoStatus: "expirado",
    historico: anexarHistorico(pedido, {
      status: "cancelado",
      em: agoraMs,
      por: "pix_expirado",
    }),
  };
}

// Decisão pura de sincronização pedido x pagamento do MP. Retorna a ação,
// as atualizações a gravar (ou null = nada a fazer, ex.: webhook duplicado)
// e se deve disparar os pushes. Quem chama grava e envia.
export function decidirSincronizacaoPix({ pedido, pagamento, agoraMs = Date.now() }) {
  const p = pedido || {};
  const pag = pagamento || {};
  const mpStatus = typeof pag.status === "string" ? pag.status : "";
  const pagamentoId =
    pag.id !== undefined && pag.id !== null && String(pag.id) !== ""
      ? String(pag.id)
      : p.pagamentoId || null;
  const comPagamentoId = pagamentoId ? { pagamentoId } : {};
  const base = {
    acao: "ignorado",
    atualizacoes: null,
    pushAdmin: false,
    pushClienteConfirmado: false,
    statusFinal: p.status || null,
    pagamentoStatusFinal: p.pagamentoStatus || null,
  };

  if (mpStatus === "approved") {
    // Conferência antes de liberar o pedido: método Pix e valor exato.
    // Divergência não libera nem cancela: marca "divergente" para revisão
    // manual (o dinheiro entrou, mas não bate com o pedido).
    const divergente = (acao) => {
      if (
        (p.status === "aguardando_pagamento" || p.status === "cancelado") &&
        p.pagamentoStatus !== "divergente"
      ) {
        return {
          ...base,
          acao,
          atualizacoes: { pagamentoStatus: "divergente", ...comPagamentoId },
          pagamentoStatusFinal: "divergente",
        };
      }
      return { ...base, acao };
    };
    if (pag.payment_method_id !== "pix") return divergente("metodo_invalido");
    if (!validarValorPagamento(p.total, pag.transaction_amount))
      return divergente("valor_divergente");

    if (p.status === "aguardando_pagamento" || p.status === "cancelado") {
      // Transição que libera o pedido (inclusive resgate de expirado que
      // pagou). É só aqui que os pushes saem — duplicado não repete.
      return {
        acao: "aprovado",
        atualizacoes: {
          status: "aguardando",
          pagamentoStatus: "pago",
          pagoEm: new Date(agoraMs),
          historico: anexarHistorico(p, { status: "aguardando", em: agoraMs, por: "pix" }),
          ...comPagamentoId,
        },
        pushAdmin: true,
        pushClienteConfirmado: true,
        statusFinal: "aguardando",
        pagamentoStatusFinal: "pago",
      };
    }
    if (p.status === "aguardando" && p.pagamentoStatus !== "pago") {
      // Já liberado, só faltava marcar pago: corrige sem push novo.
      return {
        ...base,
        acao: "aprovado",
        atualizacoes: {
          pagamentoStatus: "pago",
          pagoEm: new Date(agoraMs),
          ...comPagamentoId,
        },
        pagamentoStatusFinal: "pago",
      };
    }
    return base; // já pago / loja já avançou: idempotente, nada a fazer
  }

  if (["pending", "in_process", "authorized", "in_mediation"].includes(mpStatus)) {
    if (
      p.status === "aguardando_pagamento" &&
      (p.pagamentoStatus !== "pendente" ||
        (pagamentoId && p.pagamentoId !== pagamentoId))
    ) {
      return {
        ...base,
        acao: "pendente",
        atualizacoes: { pagamentoStatus: "pendente", ...comPagamentoId },
        pagamentoStatusFinal: "pendente",
      };
    }
    return { ...base, acao: "pendente" };
  }

  if (mpStatus === "rejected" || mpStatus === "cancelled") {
    // Escolha documentada: rejected/cancelled no MP é definitivo para esta
    // cobrança (não há como o cliente pagar esse QR depois), então o pedido
    // é cancelado já, sem esperar os 15 min. O cliente faz um pedido novo.
    // Pedido já pago/em andamento na loja nunca é cancelado por aqui.
    const pagamentoStatusFinal = mpStatus === "rejected" ? "recusado" : "cancelado";
    const acao = mpStatus === "rejected" ? "recusado" : "cancelado_mp";
    if (p.status === "aguardando_pagamento") {
      return {
        ...base,
        acao,
        atualizacoes: {
          status: "cancelado",
          pagamentoStatus: pagamentoStatusFinal,
          historico: anexarHistorico(p, { status: "cancelado", em: agoraMs, por: "pix" }),
          ...comPagamentoId,
        },
        statusFinal: "cancelado",
        pagamentoStatusFinal,
      };
    }
    if (
      p.status === "cancelado" &&
      p.pagamentoStatus !== pagamentoStatusFinal &&
      p.pagamentoStatus !== "pago"
    ) {
      return {
        ...base,
        acao,
        atualizacoes: { pagamentoStatus: pagamentoStatusFinal, ...comPagamentoId },
        pagamentoStatusFinal,
      };
    }
    return { ...base, acao };
  }

  if (mpStatus === "refunded" || mpStatus === "charged_back") {
    // Estorno não mexe no status da loja sozinho: marca e deixa para o
    // humano decidir (o pedido pode já ter sido entregue).
    if (p.pagamentoStatus !== "estornado") {
      return {
        ...base,
        acao: "estornado",
        atualizacoes: { pagamentoStatus: "estornado", ...comPagamentoId },
        pagamentoStatusFinal: "estornado",
      };
    }
    return { ...base, acao: "estornado" };
  }

  return base;
}

// --- Configuração / segredos -------------------------------------------------

function tokenMercadoPago(env) {
  const token = env && env.MERCADO_PAGO_ACCESS_TOKEN;
  return typeof token === "string" && token.trim() ? token.trim() : "";
}

// Conta de serviço do Firebase a partir do segredo JSON. null se ausente ou
// inválida (nunca lança: Pix desligado não pode quebrar o site).
export function parseContaServico(env) {
  const bruto = env && env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (typeof bruto !== "string" || !bruto.trim()) return null;
  let dados;
  try {
    dados = JSON.parse(bruto);
  } catch {
    return null;
  }
  if (!dados || typeof dados !== "object") return null;
  const clientEmail = typeof dados.client_email === "string" ? dados.client_email.trim() : "";
  const privateKey = typeof dados.private_key === "string" ? dados.private_key : "";
  if (!clientEmail.includes("@") || !privateKey.includes("BEGIN PRIVATE KEY")) return null;
  const tokenUri =
    typeof dados.token_uri === "string" && dados.token_uri.startsWith("https://")
      ? dados.token_uri
      : "https://oauth2.googleapis.com/token";
  return { client_email: clientEmail, private_key: privateKey, token_uri: tokenUri };
}

// Pix só está disponível com os dois segredos presentes e válidos.
export function pixConfigurado(env) {
  return Boolean(tokenMercadoPago(env) && parseContaServico(env));
}

function erroComCodigo(codigo, status) {
  const erro = new Error(codigo);
  erro.codigo = codigo;
  if (status) erro.status = status;
  return erro;
}

// --- Firestore autenticado (conta de serviço, OAuth2 JWT RS256) -------------

let cacheTokenFirestore = { clientEmail: "", token: "", expiraEmMs: 0 };

function base64UrlDeBytes(bytes) {
  let binario = "";
  bytes.forEach((b) => {
    binario += String.fromCharCode(b);
  });
  return btoa(binario).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDeTexto(texto) {
  return base64UrlDeBytes(new TextEncoder().encode(texto));
}

// Access token do Firestore via JWT assinado com a chave da conta de serviço
// (WebCrypto RS256, scope datastore), com cache em memória do isolate.
async function obterTokenFirestore(env, agoraMs = Date.now()) {
  const conta = parseContaServico(env);
  if (!conta) throw erroComCodigo("pix_nao_configurado", 503);
  if (
    cacheTokenFirestore.clientEmail === conta.client_email &&
    cacheTokenFirestore.token &&
    cacheTokenFirestore.expiraEmMs > agoraMs + 60 * 1000
  )
    return cacheTokenFirestore.token;

  const iat = Math.floor(agoraMs / 1000);
  const cabecalho = base64UrlDeTexto(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const corpo = base64UrlDeTexto(
    JSON.stringify({
      iss: conta.client_email,
      scope: "https://www.googleapis.com/auth/datastore",
      aud: conta.token_uri,
      iat,
      exp: iat + 3600,
    })
  );
  const pemBase64 = conta.private_key
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");
  const chaveBytes = Uint8Array.from(atob(pemBase64), (c) => c.charCodeAt(0));
  const chave = await crypto.subtle.importKey(
    "pkcs8",
    chaveBytes.buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const assinatura = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    chave,
    new TextEncoder().encode(`${cabecalho}.${corpo}`)
  );
  const jwt = `${cabecalho}.${corpo}.${base64UrlDeBytes(new Uint8Array(assinatura))}`;

  let resp;
  try {
    resp = await fetch(conta.token_uri, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }).toString(),
    });
  } catch {
    throw erroComCodigo("firestore_indisponivel", 502);
  }
  if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
  const dados = await resp.json().catch(() => ({}));
  if (!dados.access_token) throw erroComCodigo("firestore_indisponivel", 502);
  cacheTokenFirestore = {
    clientEmail: conta.client_email,
    token: dados.access_token,
    expiraEmMs: agoraMs + (Number(dados.expires_in) || 3600) * 1000,
  };
  return cacheTokenFirestore.token;
}

function urlPedidoFirestore(pedidoId) {
  return `${FIRESTORE_DOCUMENTS_URL}/pedidos/${encodeURIComponent(pedidoId)}`;
}

// Lê o pedido. 404 -> null. Com exigirAuth, falha de autenticação lança
// (antes de criar cobrança no MP); sem, cai para leitura pública se preciso.
async function lerPedidoFirestore(pedidoId, env, { exigirAuth = false } = {}) {
  const headers = {};
  if (parseContaServico(env)) {
    try {
      headers.Authorization = `Bearer ${await obterTokenFirestore(env)}`;
    } catch (erro) {
      if (exigirAuth) throw erro;
      console.log("pix: leitura do pedido sem auth (token indisponivel)");
    }
  } else if (exigirAuth) {
    throw erroComCodigo("pix_nao_configurado", 503);
  }
  let resp;
  try {
    resp = await fetch(urlPedidoFirestore(pedidoId), { headers });
  } catch {
    throw erroComCodigo("firestore_indisponivel", 502);
  }
  if (resp.status === 404) return null;
  if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
  const doc = await resp.json().catch(() => null);
  const parsed = parseDocumentoFirestore(doc);
  if (!parsed) throw erroComCodigo("firestore_indisponivel", 502);
  return { id: parsed.id || pedidoId, dados: parsed.dados };
}

// PATCH autenticado só dos campos informados (updateMask) + atualizadoEm.
async function atualizarPedidoFirestore(pedidoId, atualizacoes, env, agoraMs = Date.now()) {
  const campos = { ...atualizacoes, atualizadoEm: new Date(agoraMs) };
  const params = new URLSearchParams();
  for (const chave of Object.keys(campos)) params.append("updateMask.fieldPaths", chave);
  const token = await obterTokenFirestore(env, agoraMs);
  let resp;
  try {
    resp = await fetch(`${urlPedidoFirestore(pedidoId)}?${params.toString()}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ fields: codificarCamposFirestore(campos) }),
    });
  } catch {
    throw erroComCodigo("firestore_indisponivel", 502);
  }
  if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
  return campos;
}

// Pedidos aguardando_pagamento (para o cron expirar os vencidos).
async function consultarPedidosAguardandoPagamento(env) {
  const token = await obterTokenFirestore(env);
  let resp;
  try {
    resp = await fetch(`${FIRESTORE_DOCUMENTS_URL}:runQuery`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: "pedidos" }],
          where: {
            fieldFilter: {
              field: { fieldPath: "status" },
              op: "EQUAL",
              value: { stringValue: "aguardando_pagamento" },
            },
          },
          limit: 50,
        },
      }),
    });
  } catch {
    throw erroComCodigo("firestore_indisponivel", 502);
  }
  if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
  const linhas = await resp.json().catch(() => []);
  if (!Array.isArray(linhas)) return [];
  return linhas
    .map((linha) => parseDocumentoFirestore(linha && linha.document))
    .filter((doc) => doc && doc.id)
    .map((doc) => ({ id: doc.id, dados: doc.dados }));
}

// --- Mercado Pago -------------------------------------------------------------

async function consultarPagamentoMercadoPago(pagamentoId, env) {
  const id = String(pagamentoId);
  const ehOrder = id.startsWith("ORD");
  let resp;
  try {
    resp = await fetch(
      `${ehOrder ? MERCADO_PAGO_ORDERS_URL : MERCADO_PAGO_PAYMENTS_URL}/${encodeURIComponent(id)}`,
      { headers: { Authorization: `Bearer ${tokenMercadoPago(env)}` } }
    );
  } catch {
    throw erroComCodigo("mercado_pago_indisponivel", 502);
  }
  if (!resp.ok) throw erroComCodigo("mercado_pago_indisponivel", 502);
  const dados = await resp.json();
  return ehOrder ? normalizarOrderMercadoPago(dados) : dados;
}

async function criarPagamentoMercadoPago(payload, pedidoId, env) {
  let resp;
  try {
    resp = await fetch(MERCADO_PAGO_ORDERS_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${tokenMercadoPago(env)}`,
        "X-Idempotency-Key": chaveIdempotenciaPix(pedidoId),
      },
      body: JSON.stringify(payload),
    });
  } catch {
    throw erroComCodigo("mercado_pago_indisponivel", 502);
  }
  if (!resp.ok) {
    // Não vaza o corpo do MP para o cliente; só o status para diagnóstico.
    console.log(`pix: mercado pago recusou criacao (HTTP ${resp.status})`);
    throw erroComCodigo("mercado_pago_recusou", 502);
  }
  return normalizarOrderMercadoPago(await resp.json());
}

// Aplica a decisão de sincronização: grava no Firestore e dispara os pushes
// da transição (falha de push não desfaz nada, só registra).
async function sincronizarPedidoComPagamento({ pedidoId, pedido, pagamento, env, agoraMs }) {
  const decisao = decidirSincronizacaoPix({ pedido, pagamento, agoraMs });
  let atualizado = pedido;
  if (decisao.atualizacoes) {
    await atualizarPedidoFirestore(pedidoId, decisao.atualizacoes, env, agoraMs);
    atualizado = { ...pedido, ...decisao.atualizacoes };
  }
  const numero = numeroValido(atualizado.numero);
  if (decisao.pushAdmin) {
    const r = await enviarPush(
      montarPayload({ evento: "pedido_novo", pedidoId, numero, status: "", tipo: "" }),
      env
    );
    if (!r.ok) console.log("pix: push pedido_novo falhou:", JSON.stringify(r));
  }
  if (decisao.pushClienteConfirmado) {
    const r = await enviarPush(
      montarPayload({ evento: "pagamento_confirmado", pedidoId, numero, status: "", tipo: "" }),
      env
    );
    if (!r.ok) console.log("pix: push pagamento_confirmado falhou:", JSON.stringify(r));
  }
  return { decisao, pedido: atualizado };
}

// Expira o pedido se estiver aguardando_pagamento e vencido.
async function expirarPedidoSeVencido({ pedidoId, pedido, env, agoraMs }) {
  if (!decidirExpiracaoPix(pedido, agoraMs).expirado) return { expirou: false, pedido };
  const atualizacoes = atualizacoesExpiracaoPix(pedido, agoraMs);
  if (!atualizacoes) return { expirou: false, pedido };
  await atualizarPedidoFirestore(pedidoId, atualizacoes, env, agoraMs);
  return { expirou: true, pedido: { ...pedido, ...atualizacoes } };
}

// Cron: expira pedidos Pix vencidos. Antes de cancelar, sincroniza com o MP
// (pode ter pago); se a consulta falhar, deixa para o próximo ciclo em vez
// de cancelar um pedido possivelmente pago. Sem conta de serviço, pula.
export async function expirarPedidosPixVencidos(env, agoraMs = Date.now()) {
  if (!parseContaServico(env)) {
    console.log("pix cron: sem conta de servico, expiracao pulada");
    return { verificados: 0, expirados: 0 };
  }
  let pedidos;
  try {
    pedidos = await consultarPedidosAguardandoPagamento(env);
  } catch (erro) {
    console.log("pix cron: consulta de pedidos falhou:", erro && erro.codigo);
    return { verificados: 0, expirados: 0 };
  }
  let expirados = 0;
  for (const { id, dados } of pedidos) {
    try {
      if (!decidirExpiracaoPix(dados, agoraMs).expirado) continue;
      let atual = dados;
      if (dados.pagamentoId && tokenMercadoPago(env)) {
        let pagamento;
        try {
          pagamento = await consultarPagamentoMercadoPago(String(dados.pagamentoId), env);
        } catch {
          console.log(`pix cron: consulta MP falhou para ${id}, tenta no proximo ciclo`);
          continue;
        }
        const sync = await sincronizarPedidoComPagamento({
          pedidoId: id,
          pedido: dados,
          pagamento,
          env,
          agoraMs,
        });
        atual = sync.pedido;
      }
      const resultado = await expirarPedidoSeVencido({
        pedidoId: id,
        pedido: atual,
        env,
        agoraMs,
      });
      if (resultado.expirou) expirados++;
    } catch (erro) {
      console.log(`pix cron: erro no pedido ${id}:`, erro && erro.codigo);
    }
  }
  return { verificados: pedidos.length, expirados };
}

// --- Endpoints /pix/* ----------------------------------------------------------

async function lerCorpoJson(request, maxBytes) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > maxBytes)
    return { respostaErro: jsonResponse({ ok: false, erro: "corpo_muito_grande" }, 413) };
  let raw;
  try {
    raw = await request.text();
  } catch {
    return { respostaErro: jsonResponse({ ok: false, erro: "corpo_invalido" }, 400) };
  }
  if (raw.length > maxBytes)
    return { respostaErro: jsonResponse({ ok: false, erro: "corpo_muito_grande" }, 413) };
  try {
    return { body: JSON.parse(raw) };
  } catch {
    return { respostaErro: jsonResponse({ ok: false, erro: "json_invalido" }, 400) };
  }
}

function pedidoIdDoCorpo(body) {
  const pedidoId = body && typeof body.pedidoId === "string" ? body.pedidoId.trim() : "";
  return PEDIDO_ID_RE.test(pedidoId) ? pedidoId : "";
}

// Resposta comum de criar/status. QR só enquanto pendente; nenhum dado
// pessoal (nome/e-mail/endereço) sai daqui.
function dadosRespostaPix(pedidoId, pedido, pagamento, agoraMs) {
  const { expiraEmMs, expirado } = decidirExpiracaoPix(pedido, agoraMs);
  const qr =
    pedido.pagamentoStatus === "pendente"
      ? extrairQrPix(pagamento)
      : { qrCode: null, qrCodeBase64: null, ticketUrl: null };
  return {
    ok: true,
    pedidoId,
    numero: pedido.numero || null,
    total: Number.isFinite(pedido.total) ? pedido.total : null,
    pagamentoId:
      pedido.pagamentoId ||
      (pagamento && pagamento.id !== undefined && pagamento.id !== null
        ? String(pagamento.id)
        : null),
    status: pedido.status || null,
    pagamentoStatus: pedido.pagamentoStatus || null,
    qrCode: qr.qrCode,
    qrCodeBase64: qr.qrCodeBase64,
    ticketUrl: qr.ticketUrl,
    expiraEmMs,
    expirado,
  };
}

function handlePixConfig(request, env) {
  if (request.method !== "GET")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405, { Allow: "GET" });
  // Só o booleano: nenhum segredo ou pista de qual falta.
  return jsonResponse(
    { ok: true, pixDisponivel: pixConfigurado(env), expiracaoMinutos: 15 },
    200
  );
}

async function handlePixCriar(request, env) {
  if (request.method !== "POST")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405, { Allow: "POST" });
  if (!pixConfigurado(env))
    return jsonResponse({ ok: false, erro: "pix_nao_configurado" }, 503);

  const { body, respostaErro } = await lerCorpoJson(request, MAX_BODY_BYTES);
  if (respostaErro) return respostaErro;
  const pedidoId = pedidoIdDoCorpo(body);
  if (!pedidoId) return jsonResponse({ ok: false, erro: "pedido_id_invalido" }, 400);

  const agoraMs = Date.now();
  let registro;
  try {
    registro = await lerPedidoFirestore(pedidoId, env, { exigirAuth: true });
  } catch {
    return jsonResponse({ ok: false, erro: "firestore_indisponivel" }, 502);
  }
  if (!registro) return jsonResponse({ ok: false, erro: "pedido_nao_encontrado" }, 404);
  let pedido = registro.dados;

  if (pedido.status !== "aguardando_pagamento" && pedido.status !== "cancelado")
    return jsonResponse(
      { ok: false, erro: "status_invalido", statusAtual: pedido.status || null },
      409
    );
  if (pedido.pagamento !== "pix" && pedido.formaPagamento !== "pix")
    return jsonResponse({ ok: false, erro: "pagamento_nao_pix" }, 409);
  if (!Number.isFinite(pedido.total) || Math.round(pedido.total) !== pedido.total || pedido.total <= 0)
    return jsonResponse({ ok: false, erro: "total_invalido" }, 422);
  if (!emailValido(resolverEmailCliente(pedido)))
    return jsonResponse({ ok: false, erro: "email_invalido" }, 422);

  const { expiraEmMs, expirado } = decidirExpiracaoPix(pedido, agoraMs);
  const expiraEmFinalMs = expiraEmMs !== null ? expiraEmMs : agoraMs + PIX_EXPIRACAO_APP_MS;

  // Já existe cobrança: consulta o MP e reaproveita/sincroniza em vez de
  // criar outra (inclusive resgatar pedido expirado que pagou).
  if (pedido.pagamentoId) {
    let pagamento;
    try {
      pagamento = await consultarPagamentoMercadoPago(String(pedido.pagamentoId), env);
    } catch {
      return jsonResponse({ ok: false, erro: "mercado_pago_indisponivel" }, 502);
    }
    try {
      const sync = await sincronizarPedidoComPagamento({
        pedidoId,
        pedido,
        pagamento,
        env,
        agoraMs,
      });
      pedido = sync.pedido;
    } catch {
      return jsonResponse({ ok: false, erro: "firestore_indisponivel" }, 502);
    }
    if (pedido.status === "aguardando" && pedido.pagamentoStatus === "pago")
      return jsonResponse(dadosRespostaPix(pedidoId, pedido, pagamento, agoraMs), 200);
    if (pedido.status === "cancelado") {
      const recusado =
        pedido.pagamentoStatus === "recusado" || pedido.pagamentoStatus === "cancelado";
      return jsonResponse(
        {
          ok: false,
          erro: recusado && !expirado ? "pagamento_recusado" : "pedido_expirado",
          statusAtual: pedido.status,
          pagamentoStatus: pedido.pagamentoStatus || null,
        },
        recusado && !expirado ? 409 : 410
      );
    }
    if (expirado) {
      try {
        await expirarPedidoSeVencido({ pedidoId, pedido, env, agoraMs });
      } catch {
        return jsonResponse({ ok: false, erro: "firestore_indisponivel" }, 502);
      }
      return jsonResponse({ ok: false, erro: "pedido_expirado" }, 410);
    }
    // Pendente e dentro do prazo: devolve o mesmo QR.
    return jsonResponse(dadosRespostaPix(pedidoId, pedido, pagamento, agoraMs), 200);
  }

  if (pedido.status === "cancelado")
    return jsonResponse({ ok: false, erro: "pedido_cancelado" }, 410);
  if (expirado) {
    try {
      await expirarPedidoSeVencido({ pedidoId, pedido, env, agoraMs });
    } catch {
      return jsonResponse({ ok: false, erro: "firestore_indisponivel" }, 502);
    }
    return jsonResponse({ ok: false, erro: "pedido_expirado" }, 410);
  }

  let pagamento;
  try {
    pagamento = await criarPagamentoMercadoPago(
      montarPayloadPixMercadoPago({ pedidoId, pedido, agoraMs }),
      pedidoId,
      env
    );
  } catch (erro) {
    return jsonResponse(
      { ok: false, erro: (erro && erro.codigo) || "mercado_pago_indisponivel" },
      502
    );
  }
  if (!pagamento || pagamento.id === undefined || pagamento.id === null)
    return jsonResponse({ ok: false, erro: "mercado_pago_indisponivel" }, 502);

  // Salva a cobrança no pedido. Se gravar falhar, o QR ainda é devolvido:
  // a cobrança existe e o webhook (external_reference) sincroniza depois.
  pedido = {
    ...pedido,
    pagamentoId: String(pagamento.id),
    pagamentoStatus: "pendente",
    pixExpiraEmMs: expiraEmFinalMs,
  };
  try {
    await atualizarPedidoFirestore(
      pedidoId,
      {
        pagamentoId: pedido.pagamentoId,
        pagamentoStatus: "pendente",
        pixExpiraEmMs: expiraEmFinalMs,
      },
      env,
      agoraMs
    );
  } catch {
    console.log(`pix: nao salvou pagamentoId no pedido ${pedidoId} (webhook sincroniza)`);
  }
  // Pagamento já aprovado na criação (raro no Pix): sincroniza na hora.
  if (pagamento.status === "approved") {
    try {
      const sync = await sincronizarPedidoComPagamento({
        pedidoId,
        pedido,
        pagamento,
        env,
        agoraMs,
      });
      pedido = sync.pedido;
    } catch {
      console.log(`pix: sincronizacao imediata falhou para ${pedidoId} (webhook sincroniza)`);
    }
  }
  return jsonResponse(dadosRespostaPix(pedidoId, pedido, pagamento, agoraMs), 200);
}

async function handlePixWebhook(request, env) {
  if (request.method !== "POST")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405, { Allow: "POST" });
  if (!pixConfigurado(env))
    return jsonResponse({ ok: false, erro: "pix_nao_configurado" }, 503);

  const url = new URL(request.url);
  // Corpo é só dica de qual pagamento consultar; JSON inválido não impede
  // usar a query. Nunca confiamos em status/valor vindos daqui.
  let body = {};
  try {
    const raw = await request.text();
    if (raw && raw.length <= 16384) body = JSON.parse(raw);
  } catch {
    body = {};
  }
  const evento = extrairEventoWebhookPix(body, url.searchParams);
  const tipoPagamento =
    !evento.tipo ||
    ["order", "orders", "payment", "payments"].includes(evento.tipo) ||
    evento.acao.startsWith("order") ||
    evento.acao.startsWith("payment");
  if (!tipoPagamento)
    return jsonResponse({ ok: true, ignorado: true, motivo: "tipo_nao_pagamento" }, 200);
  if (!evento.pagamentoId)
    return jsonResponse({ ok: false, erro: "pagamento_id_invalido" }, 400);

  let pagamento;
  try {
    pagamento = await consultarPagamentoMercadoPago(evento.pagamentoId, env);
  } catch {
    // 502 para o Mercado Pago reenviar a notificação depois.
    return jsonResponse({ ok: false, erro: "mercado_pago_indisponivel" }, 502);
  }
  const pedidoId =
    typeof pagamento.external_reference === "string"
      ? pagamento.external_reference.trim()
      : "";
  if (!PEDIDO_ID_RE.test(pedidoId)) {
    console.log("pix webhook: pagamento sem pedido conhecido, ignorado");
    return jsonResponse({ ok: true, ignorado: true, motivo: "sem_pedido" }, 200);
  }

  const agoraMs = Date.now();
  let registro;
  try {
    registro = await lerPedidoFirestore(pedidoId, env, { exigirAuth: true });
  } catch {
    return jsonResponse({ ok: false, erro: "firestore_indisponivel" }, 502);
  }
  if (!registro) {
    console.log(`pix webhook: pedido ${pedidoId} nao encontrado, ignorado`);
    return jsonResponse({ ok: true, ignorado: true, motivo: "pedido_nao_encontrado" }, 200);
  }

  try {
    const sync = await sincronizarPedidoComPagamento({
      pedidoId,
      pedido: registro.dados,
      pagamento,
      env,
      agoraMs,
    });
    if (sync.decisao.acao === "valor_divergente" || sync.decisao.acao === "metodo_invalido")
      console.log(`pix webhook: ${sync.decisao.acao} no pedido ${pedidoId}, revisao manual`);
    return jsonResponse(
      {
        ok: true,
        pedidoId,
        acao: sync.decisao.acao,
        status: sync.pedido.status || null,
        pagamentoStatus: sync.pedido.pagamentoStatus || null,
      },
      200
    );
  } catch {
    // Gravar falhou: 502 para o MP reenviar (a sincronização é idempotente).
    return jsonResponse({ ok: false, erro: "firestore_indisponivel" }, 502);
  }
}

async function handlePixStatus(request, env) {
  if (request.method !== "GET" && request.method !== "POST")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405, {
      Allow: "GET, POST",
    });
  const url = new URL(request.url);
  let pedidoId = (url.searchParams.get("pedidoId") || "").trim();
  if (!pedidoId && request.method === "POST") {
    const { body, respostaErro } = await lerCorpoJson(request, MAX_BODY_BYTES);
    if (respostaErro) return respostaErro;
    pedidoId = pedidoIdDoCorpo(body);
  }
  if (!PEDIDO_ID_RE.test(pedidoId))
    return jsonResponse({ ok: false, erro: "pedido_id_invalido" }, 400);

  const agoraMs = Date.now();
  let registro;
  try {
    registro = await lerPedidoFirestore(pedidoId, env);
  } catch {
    return jsonResponse({ ok: false, erro: "firestore_indisponivel" }, 502);
  }
  if (!registro) return jsonResponse({ ok: false, erro: "pedido_nao_encontrado" }, 404);
  let pedido = registro.dados;
  let pagamento = null;
  let consultaMpFalhou = false;

  // Sincroniza com o MP quando há cobrança em aberto (pega pagamento que o
  // webhook ainda não trouxe, inclusive depois da expiração do app).
  if (
    pedido.pagamentoId &&
    pedido.pagamentoStatus !== "pago" &&
    (pedido.status === "aguardando_pagamento" || pedido.status === "cancelado") &&
    pixConfigurado(env)
  ) {
    try {
      pagamento = await consultarPagamentoMercadoPago(String(pedido.pagamentoId), env);
      const sync = await sincronizarPedidoComPagamento({
        pedidoId,
        pedido,
        pagamento,
        env,
        agoraMs,
      });
      pedido = sync.pedido;
    } catch {
      // Status continua respondendo com o que tem; o próximo polling tenta
      // de novo. Só não expira sem saber se pagou (abaixo).
      consultaMpFalhou = true;
      console.log(`pix status: sincronizacao falhou para ${pedidoId}`);
    }
  }

  if (
    pedido.status === "aguardando_pagamento" &&
    decidirExpiracaoPix(pedido, agoraMs).expirado &&
    parseContaServico(env) &&
    !consultaMpFalhou
  ) {
    try {
      const resultado = await expirarPedidoSeVencido({ pedidoId, pedido, env, agoraMs });
      pedido = resultado.pedido;
    } catch {
      console.log(`pix status: expiracao falhou para ${pedidoId}`);
    }
  }

  return jsonResponse(
    { ...dadosRespostaPix(pedidoId, pedido, pagamento, agoraMs), pixDisponivel: pixConfigurado(env) },
    200
  );
}

// ---------------------------------------------------------------------------
// Pedido com valores conferidos no servidor (POST /pedido/criar).
//
// O total NÃO é confiado ao frontend: o cliente manda só itens (id, qtd,
// sabor) e os dados do pedido; o Worker lê produtos e config da loja no
// Firestore, recalcula subtotal/taxa/total/pedido mínimo com os preços
// oficiais e cria o documento já validado (valorValidado=true) via conta
// de serviço. Se o total que o cliente viu divergir do oficial (preço
// mudou no Admin com a sacola aberta), responde 409 valores_atualizados
// SEM criar o pedido, para o cliente conferir e confirmar de novo.
//
// Rede de segurança: o cron confere pedidos recentes ainda não validados
// (ex.: fallback direto do cliente quando este Worker está fora, ou escrita
// direta antiga) e corrige os valores no documento. Fechar a brecha de vez
// pede a regra do Firestore negando create direto do cliente (README).
// ---------------------------------------------------------------------------

const FOTO_CLIENTE_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const CHAVE_CLIENTE_RE = /^[A-Za-z0-9_-]{8,64}$/;

// Recalcula os itens com os preços oficiais. produtos: mapa id -> dados do
// documento em cardapio_produtos. Retorna {ok, itens, subtotal} ou
// {ok:false, erro, produtoId}.
export function recalcularItensPedido(itensRaw, produtos) {
  if (!Array.isArray(itensRaw) || !itensRaw.length || itensRaw.length > 50)
    return { ok: false, erro: "itens_invalidos" };
  const qtdPorProduto = {};
  const itens = [];
  let subtotal = 0;
  for (const bruto of itensRaw) {
    if (!bruto || typeof bruto !== "object") return { ok: false, erro: "itens_invalidos" };
    const id = typeof bruto.id === "string" ? bruto.id.trim() : "";
    const produto = id ? produtos[id] : null;
    if (!produto) return { ok: false, erro: "item_inexistente", produtoId: id };
    if (produto.active === false) return { ok: false, erro: "item_esgotado", produtoId: id };
    const qtd = Math.round(Number(bruto.qtd));
    if (!Number.isFinite(qtd) || qtd < 1 || qtd > 99)
      return { ok: false, erro: "itens_invalidos", produtoId: id };
    const sabores = Array.isArray(produto.flavors)
      ? produto.flavors.filter((s) => typeof s === "string" && s.trim())
      : [];
    let sabor = typeof bruto.sabor === "string" ? bruto.sabor.trim() : "";
    if (sabores.length) {
      if (!sabores.includes(sabor)) return { ok: false, erro: "sabor_invalido", produtoId: id };
    } else sabor = "";
    const preco = Math.round(Number(produto.price));
    if (!Number.isFinite(preco) || preco < 0)
      return { ok: false, erro: "item_inexistente", produtoId: id };
    qtdPorProduto[id] = (qtdPorProduto[id] || 0) + qtd;
    const estoque =
      produto.stock === null || produto.stock === undefined || produto.stock === ""
        ? null
        : Number(produto.stock);
    if (estoque !== null && Number.isFinite(estoque) && qtdPorProduto[id] > estoque)
      return { ok: false, erro: "item_esgotado", produtoId: id };
    itens.push({
      id,
      nome: String(produto.name || id).slice(0, 120),
      qtd,
      preco,
      sabor,
    });
    subtotal += preco * qtd;
  }
  return { ok: true, itens, subtotal };
}

// Valores oficiais a partir dos itens recalculados + config da loja.
// Retirada não paga taxa nem tem pedido mínimo.
export function recalcularValoresPedido(itensRaw, tipo, produtos, config) {
  const recalc = recalcularItensPedido(itensRaw, produtos);
  if (!recalc.ok) return recalc;
  const entrega = tipo === "entrega";
  const taxa = entrega ? Math.max(0, Math.round(Number(config.deliveryFee) || 0)) : 0;
  const minimo = Math.max(0, Math.round(Number(config.minOrder) || 0));
  if (entrega && minimo > 0 && recalc.subtotal < minimo)
    return { ok: false, erro: "abaixo_minimo", minimo, subtotal: recalc.subtotal };
  return {
    ok: true,
    itens: recalc.itens,
    subtotal: recalc.subtotal,
    taxa,
    total: recalc.subtotal + taxa,
  };
}

// Valida o corpo inteiro e monta o documento oficial do pedido (sem numero/
// timestamps, que entram na criação). Pura/testável.
export function montarPedidoServidor(body, produtos, config) {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return { ok: false, erro: "corpo_invalido", status: 400 };
  const tipo = body.tipo === "retirada" ? "retirada" : body.tipo === "entrega" ? "entrega" : "";
  const pagamento =
    body.pagamento === "pix" ? "pix" : body.pagamento === "dinheiro" ? "dinheiro" : "";
  const nome = typeof body.nome === "string" ? body.nome.trim().slice(0, 80) : "";
  if (!tipo || !pagamento || !nome)
    return { ok: false, erro: "dados_invalidos", status: 422 };
  const endereco =
    tipo === "entrega" && typeof body.endereco === "string"
      ? body.endereco.trim().slice(0, 300)
      : "";
  const latitude = Number(body.latitude);
  const longitude = Number(body.longitude);
  const temGps =
    tipo === "entrega" &&
    Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
    Number.isFinite(longitude) && Math.abs(longitude) <= 180;
  if (tipo === "entrega" && !endereco && !temGps)
    return { ok: false, erro: "endereco_obrigatorio", status: 422 };
  const email = typeof body.emailCliente === "string" ? body.emailCliente.trim() : "";
  if (pagamento === "pix" && !emailValido(email))
    return { ok: false, erro: "email_invalido", status: 422 };

  const valores = recalcularValoresPedido(body.itens, tipo, produtos, config);
  if (!valores.ok) return { ...valores, status: 422 };

  // Total que o cliente viu na sacola: divergiu do oficial, não cria —
  // o cliente mostra os valores novos e a pessoa confirma de novo.
  const esperado = Number(body.totalEsperado);
  if (Number.isFinite(esperado) && Math.round(esperado) !== valores.total)
    return {
      ok: false,
      erro: "valores_atualizados",
      status: 409,
      valores: {
        itens: valores.itens,
        subtotal: valores.subtotal,
        taxa: valores.taxa,
        total: valores.total,
      },
    };

  let trocoPara = null;
  if (pagamento === "dinheiro" && body.trocoPara !== null && body.trocoPara !== undefined) {
    trocoPara = Math.round(Number(body.trocoPara));
    if (!Number.isFinite(trocoPara) || trocoPara < valores.total)
      return { ok: false, erro: "troco_invalido", status: 422 };
  }
  const pedido = {
    itens: valores.itens,
    subtotal: valores.subtotal,
    taxa: valores.taxa,
    total: valores.total,
    tipo,
    nome,
    endereco,
    pagamento,
    trocoPara,
    observacao: typeof body.observacao === "string" ? body.observacao.trim().slice(0, 500) : "",
    status: pagamento === "pix" ? "aguardando_pagamento" : "aguardando",
    valorValidado: true,
    origemValores: "servidor",
  };
  if (pagamento === "pix") pedido.emailCliente = email;
  const foto = typeof body.fotoCliente === "string" ? body.fotoCliente : "";
  if (foto && foto.length <= 60000 && FOTO_CLIENTE_RE.test(foto)) pedido.fotoCliente = foto;
  if (temGps) {
    pedido.latitude = latitude;
    pedido.longitude = longitude;
    const precisao = Number(body.precisaoGps);
    if (Number.isFinite(precisao) && precisao >= 0) pedido.precisaoGps = precisao;
  }
  const chave = typeof body.chaveCliente === "string" ? body.chaveCliente.trim() : "";
  if (CHAVE_CLIENTE_RE.test(chave)) pedido.chaveCliente = chave;
  return { ok: true, pedido, valores };
}

// Lê cardápio + config com a conta de serviço (listar a coleção sem auth
// é negado pelas regras atuais; get de documento público funciona, list não).
// null se falhar.
async function lerCardapioFirestore(env) {
  let resp;
  try {
    const token = await obterTokenFirestore(env);
    resp = await fetch(`${FIRESTORE_DOCUMENTS_URL}/cardapio_produtos?pageSize=300`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    return null;
  }
  if (!resp.ok) return null;
  const dados = await resp.json().catch(() => null);
  const docs = dados && Array.isArray(dados.documents) ? dados.documents : null;
  if (!docs) return null;
  const produtos = {};
  let config = null;
  for (const doc of docs) {
    const parsed = parseDocumentoFirestore(doc);
    if (!parsed || !parsed.id) continue;
    if (parsed.id === "config-loja") config = parseConfigLoja(doc.fields);
    else produtos[parsed.id] = parsed.dados;
  }
  return { produtos, config: config || parseConfigLoja(null) };
}

async function buscarPedidoPorChave(chave, env) {
  const token = await obterTokenFirestore(env);
  let resp;
  try {
    resp = await fetch(`${FIRESTORE_DOCUMENTS_URL}:runQuery`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: "pedidos" }],
          where: {
            fieldFilter: {
              field: { fieldPath: "chaveCliente" },
              op: "EQUAL",
              value: { stringValue: chave },
            },
          },
          limit: 1,
        },
      }),
    });
  } catch {
    throw erroComCodigo("firestore_indisponivel", 502);
  }
  if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
  const linhas = await resp.json().catch(() => []);
  if (!Array.isArray(linhas)) return null;
  for (const linha of linhas) {
    const parsed = parseDocumentoFirestore(linha && linha.document);
    if (parsed && parsed.id) return { id: parsed.id, dados: parsed.dados };
  }
  return null;
}

async function criarPedidoFirestore(pedido, env, agoraMs = Date.now()) {
  const numero = "CL-" + String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  const documento = {
    ...pedido,
    numero,
    criadoEm: new Date(agoraMs),
    criadoEmMs: agoraMs,
    atualizadoEm: new Date(agoraMs),
    historico: [{ status: pedido.status, em: agoraMs }],
  };
  const token = await obterTokenFirestore(env, agoraMs);
  let resp;
  try {
    resp = await fetch(`${FIRESTORE_DOCUMENTS_URL}/pedidos`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ fields: codificarCamposFirestore(documento) }),
    });
  } catch {
    throw erroComCodigo("firestore_indisponivel", 502);
  }
  if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
  const doc = await resp.json().catch(() => null);
  const parsed = parseDocumentoFirestore(doc);
  if (!parsed || !parsed.id) throw erroComCodigo("firestore_indisponivel", 502);
  return { id: parsed.id, numero, documento };
}

async function handlePedidoCriar(request, env) {
  if (request.method !== "POST")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405, { Allow: "POST" });
  // Foto de perfil (~40KB base64) entra no corpo: teto maior que o /notify.
  const { body, respostaErro } = await lerCorpoJson(request, 128 * 1024);
  if (respostaErro) return respostaErro;
  if (!parseContaServico(env))
    return jsonResponse({ ok: false, erro: "servidor_nao_configurado" }, 503);
  try {
    // Retry do mesmo toque (rede caiu depois de criar): devolve o mesmo
    // pedido em vez de duplicar.
    const chave =
      body && typeof body.chaveCliente === "string" ? body.chaveCliente.trim() : "";
    if (CHAVE_CLIENTE_RE.test(chave)) {
      const existente = await buscarPedidoPorChave(chave, env);
      if (existente)
        return jsonResponse(
          {
            ok: true,
            id: existente.id,
            numero: numeroValido(existente.dados.numero),
            subtotal: existente.dados.subtotal,
            taxa: existente.dados.taxa,
            total: existente.dados.total,
            itens: existente.dados.itens,
            status: existente.dados.status,
            repetido: true,
          },
          200
        );
    }
    const cardapio = await lerCardapioFirestore(env);
    if (!cardapio)
      return jsonResponse({ ok: false, erro: "firestore_indisponivel" }, 502);
    const montado = montarPedidoServidor(body, cardapio.produtos, cardapio.config);
    if (!montado.ok)
      return jsonResponse(
        {
          ok: false,
          erro: montado.erro,
          ...(montado.produtoId ? { produtoId: montado.produtoId } : {}),
          ...(montado.valores ? { valores: montado.valores } : {}),
          ...(montado.minimo ? { minimo: montado.minimo, subtotal: montado.subtotal } : {}),
        },
        montado.status || 422
      );
    const criado = await criarPedidoFirestore(montado.pedido, env);
    return jsonResponse(
      {
        ok: true,
        id: criado.id,
        numero: criado.numero,
        subtotal: montado.valores.subtotal,
        taxa: montado.valores.taxa,
        total: montado.valores.total,
        itens: montado.valores.itens,
        status: montado.pedido.status,
      },
      200
    );
  } catch (erro) {
    const codigo = erro && erro.codigo ? erro.codigo : "firestore_indisponivel";
    return jsonResponse(
      { ok: false, erro: codigo === "pix_nao_configurado" ? "servidor_nao_configurado" : codigo },
      (erro && erro.status) || 502
    );
  }
}

// Cron: confere pedidos recentes ainda sem valorValidado (fallback direto
// do cliente ou escrita antiga) e corrige os valores no documento. Pedido
// Pix já com cobrança gerada não tem o total trocado (quebraria a conferência
// do pagamento): só ganha a marca valorSuspeito para a loja olhar.
export async function corrigirValoresPedidosRecentes(env, agoraMs = Date.now()) {
  if (!parseContaServico(env)) return { verificados: 0, corrigidos: 0, suspeitos: 0 };
  const cardapio = await lerCardapioFirestore(env);
  if (!cardapio) return { verificados: 0, corrigidos: 0, suspeitos: 0 };
  let pedidos;
  try {
    const token = await obterTokenFirestore(env, agoraMs);
    const resp = await fetch(`${FIRESTORE_DOCUMENTS_URL}:runQuery`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: "pedidos" }],
          where: {
            fieldFilter: {
              field: { fieldPath: "status" },
              op: "IN",
              value: {
                arrayValue: {
                  values: [
                    { stringValue: "aguardando" },
                    { stringValue: "aguardando_pagamento" },
                  ],
                },
              },
            },
          },
          limit: 50,
        },
      }),
    });
    if (!resp.ok) return { verificados: 0, corrigidos: 0, suspeitos: 0 };
    const linhas = await resp.json().catch(() => []);
    pedidos = (Array.isArray(linhas) ? linhas : [])
      .map((linha) => parseDocumentoFirestore(linha && linha.document))
      .filter((doc) => doc && doc.id)
      .map((doc) => ({ id: doc.id, dados: doc.dados }));
  } catch {
    return { verificados: 0, corrigidos: 0, suspeitos: 0 };
  }
  let corrigidos = 0;
  let suspeitos = 0;
  for (const { id, dados } of pedidos) {
    try {
      if (dados.valorValidado === true || dados.valorSuspeito === true) continue;
      const valores = recalcularValoresPedido(
        dados.itens,
        dados.tipo === "retirada" ? "retirada" : "entrega",
        cardapio.produtos,
        cardapio.config
      );
      const divergente =
        !valores.ok ||
        valores.subtotal !== Math.round(Number(dados.subtotal) || 0) ||
        valores.taxa !== Math.round(Number(dados.taxa) || 0) ||
        valores.total !== Math.round(Number(dados.total) || 0);
      if (valores.ok && !(divergente && dados.pagamentoId)) {
        const historico = Array.isArray(dados.historico) ? dados.historico.slice(-20) : [];
        if (divergente)
          historico.push({ status: dados.status, em: agoraMs, nota: "valores_corrigidos_servidor" });
        await atualizarPedidoFirestore(
          id,
          {
            itens: valores.itens,
            subtotal: valores.subtotal,
            taxa: valores.taxa,
            total: valores.total,
            valorValidado: true,
            origemValores: "servidor",
            historico,
          },
          env,
          agoraMs
        );
        if (divergente) corrigidos++;
      } else {
        await atualizarPedidoFirestore(
          id,
          { valorValidado: false, valorSuspeito: true },
          env,
          agoraMs
        );
        suspeitos++;
      }
    } catch (erro) {
      console.log(`valores cron: erro no pedido ${id}:`, erro && erro.codigo);
    }
  }
  return { verificados: pedidos.length, corrigidos, suspeitos };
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

const FIRESTORE_CONFIG_URL = `${FIRESTORE_DOCUMENTS_URL}/cardapio_produtos/config-loja`;

const CONFIG_PADRAO = {
  storeName: "Casa do Lanche",
  deliveryFee: 300,
  minOrder: 1500,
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

  const num = (v) =>
    v && (v.integerValue !== undefined || v.doubleValue !== undefined)
      ? Number(v.integerValue !== undefined ? v.integerValue : v.doubleValue)
      : null;
  const deliveryFee = num(f.deliveryFee);
  const minOrder = num(f.minOrder);
  return {
    storeName: str(f.storeName) || CONFIG_PADRAO.storeName,
    deliveryFee:
      deliveryFee !== null && Number.isFinite(deliveryFee) && deliveryFee >= 0
        ? Math.round(deliveryFee)
        : CONFIG_PADRAO.deliveryFee,
    minOrder:
      minOrder !== null && Number.isFinite(minOrder) && minOrder >= 0
        ? Math.round(minOrder)
        : CONFIG_PADRAO.minOrder,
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
    existing_android_channel_id: ANDROID_CHANNEL_ID,
    priority: 10,
    filters: [{ field: "tag", key: "papel", relation: "=", value: "cliente" }],
    headings: { en: aviso.titulo, pt: aviso.titulo },
    contents: { en: aviso.mensagem, pt: aviso.mensagem },
    data: { evento: "horario_loja", tipo,
      destinoUrl: SITE_URL + "/?destino=inicio" },
  };
}

// Envia um payload ao OneSignal com o segredo do ambiente.
// Retorna {ok} sem lançar; sem segredo, ok=false e nada quebra.
async function enviarPush(payload, env) {
  const restKey = env && env.ONESIGNAL_REST_KEY;
  if (!restKey) return { ok: false, erro: "push_nao_configurado" };
  const tentar = async (corpo) => {
    let upstream;
    try {
      upstream = await fetch(ONESIGNAL_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Authorization: `Key ${restKey}`,
        },
        body: JSON.stringify(corpo),
      });
    } catch {
      return { ok: false, erro: "onesignal_indisponivel" };
    }
    let result = {};
    try {
      result = await upstream.json();
    } catch {
      result = {};
    }
    // OneSignal pode responder 200 com "errors" (ex.: canal inválido):
    // isso é recusa, não sucesso.
    const erros = result && result.errors;
    if (!upstream.ok || (erros && (!Array.isArray(erros) || erros.length > 0)))
      // detalhe: texto do erro do OneSignal (sem segredo) para diagnosticar
      // pelo /notify — ex.: "All included players are not subscribed"
      // significa que nenhuma tag casou com aparelho inscrito.
      return { ok: false, erro: "onesignal_recusou", status: upstream.status,
        detalhe: JSON.stringify(erros || result || {}).slice(0, 300) };
    return { ok: true, recipients: result.recipients ?? null };
  };
  const primeira = await tentar(payload);
  if (primeira.ok) return primeira;
  // Fallback: se o canal for o problema, reenvia sem canal — melhor a
  // notificação chegar no canal padrão do que não chegar.
  if (payload.existing_android_channel_id || payload.android_channel_id) {
    const semCanal = { ...payload };
    delete semCanal.existing_android_channel_id;
    delete semCanal.android_channel_id;
    const segunda = await tentar(semCanal);
    if (segunda.ok) return { ...segunda, fallbackSemCanal: true };
  }
  return primeira;
}


// ---------------------------------------------------------------------------
// Chat temporário por pedido: mensagens vivem em
// pedidos/{id}/mensagens. A interface só mostra o chat durante o pedido e
// por 24h depois de finalizado; a limpeza de verdade apaga as mensagens de
// pedidos finalizados há mais de 7 dias, no cron, usando a conta de
// serviço (que ignora as regras). Sem o segredo FIREBASE_SERVICE_ACCOUNT_JSON
// nada é apagado — o chat apenas some da interface.
// ---------------------------------------------------------------------------

const CHAT_LIMPEZA_APOS_MS = 7 * 24 * 60 * 60 * 1000;
const STATUS_FINAIS = new Set(["entregue", "recusado", "cancelado"]);

// Instante em que o pedido finalizou (ms), a partir dos campos gravados.
export function finalizadoEmMs(pedido) {
  if (!pedido || typeof pedido !== "object") return 0;
  const paraMs = (v) => {
    if (v instanceof Date) return v.getTime();
    if (typeof v === "number" && Number.isFinite(v)) return v;
    return 0;
  };
  const historico = Array.isArray(pedido.historico) ? pedido.historico : [];
  const ultimo = historico.length ? paraMs(historico[historico.length - 1]?.em) : 0;
  return (
    paraMs(pedido.entregueEm) ||
    paraMs(pedido.recusadoEm) ||
    ultimo ||
    paraMs(pedido.atualizadoEm) ||
    paraMs(pedido.criadoEmMs) ||
    0
  );
}

// Decide se as mensagens deste pedido já podem ser apagadas. Pura/testável.
export function decidirLimpezaChat(pedido, agoraMs = Date.now()) {
  if (!pedido || !STATUS_FINAIS.has(pedido.status)) return false;
  const fim = finalizadoEmMs(pedido);
  return fim > 0 && agoraMs - fim > CHAT_LIMPEZA_APOS_MS;
}

async function consultarPedidosFinalizados(env) {
  const token = await obterTokenFirestore(env);
  let resp;
  try {
    resp = await fetch(`${FIRESTORE_DOCUMENTS_URL}:runQuery`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: "pedidos" }],
          where: {
            fieldFilter: {
              field: { fieldPath: "status" },
              op: "IN",
              value: {
                arrayValue: {
                  values: [...STATUS_FINAIS].map((s) => ({ stringValue: s })),
                },
              },
            },
          },
          limit: 50,
        },
      }),
    });
  } catch {
    throw erroComCodigo("firestore_indisponivel", 502);
  }
  if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
  const linhas = await resp.json().catch(() => []);
  if (!Array.isArray(linhas)) return [];
  return linhas
    .map((linha) => parseDocumentoFirestore(linha && linha.document))
    .filter((doc) => doc && doc.id)
    .map((doc) => ({ id: doc.id, dados: doc.dados }));
}

// Apaga as mensagens de um pedido (até 200 por ciclo; o resto vai no
// próximo). Retorna quantas foram apagadas.
async function apagarMensagensDoPedido(pedidoId, env) {
  const token = await obterTokenFirestore(env);
  const base = `${urlPedidoFirestore(pedidoId)}/mensagens`;
  let resp;
  try {
    resp = await fetch(`${base}?pageSize=200`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  } catch {
    throw erroComCodigo("firestore_indisponivel", 502);
  }
  if (resp.status === 404) return 0;
  if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
  const dados = await resp.json().catch(() => ({}));
  const docs = Array.isArray(dados.documents) ? dados.documents : [];
  let apagadas = 0;
  for (const doc of docs) {
    const nome = doc && typeof doc.name === "string" ? doc.name : "";
    const msgId = nome ? nome.split("/").pop() : "";
    if (!msgId) continue;
    try {
      const del = await fetch(`${base}/${encodeURIComponent(msgId)}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (del.ok || del.status === 404) apagadas++;
    } catch {
      // Falha numa mensagem não impede as outras; próximo ciclo tenta de novo.
    }
  }
  return apagadas;
}

// Cron (1x por hora basta): apaga mensagens de pedidos finalizados há
// mais de 7 dias. Sem conta de serviço, pula sem quebrar nada.
export async function limparChatsAntigos(env, agoraMs = Date.now()) {
  if (!parseContaServico(env)) return { verificados: 0, pedidosLimpos: 0, mensagensApagadas: 0 };
  let pedidos;
  try {
    pedidos = await consultarPedidosFinalizados(env);
  } catch (erro) {
    console.log("chat cron: consulta de pedidos falhou:", erro && erro.codigo);
    return { verificados: 0, pedidosLimpos: 0, mensagensApagadas: 0 };
  }
  let pedidosLimpos = 0;
  let mensagensApagadas = 0;
  for (const { id, dados } of pedidos) {
    if (pedidosLimpos >= 10) break; // teto por ciclo; o resto vai no próximo
    if (!decidirLimpezaChat(dados, agoraMs)) continue;
    try {
      const n = await apagarMensagensDoPedido(id, env);
      if (n > 0) {
        pedidosLimpos++;
        mensagensApagadas += n;
      }
    } catch (erro) {
      console.log(`chat cron: erro no pedido ${id}:`, erro && erro.codigo);
    }
  }
  return { verificados: pedidos.length, pedidosLimpos, mensagensApagadas };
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
  const agoraMs = event.scheduledTime || Date.now();
  // Push de horário e expiração do Pix são independentes: um falhar não
  // pode impedir o outro neste ciclo do cron.
  try {
    const agora = partesSaoPaulo(new Date(agoraMs));
    const config = await lerConfigLoja();
    if (!config) {
      console.log("push horario: config indisponivel, nada enviado");
    } else {
      const tipos = decidirAvisosHorario(config, agora);
      for (const tipo of tipos) {
        const r = await enviarPush(montarPayloadHorario(tipo, config, agora), env);
        console.log(`push horario ${tipo}:`, JSON.stringify(r));
      }
    }
  } catch (erro) {
    console.log("push horario: erro inesperado:", erro && erro.message);
  }
  try {
    const valores = await corrigirValoresPedidosRecentes(env, agoraMs);
    if (valores.corrigidos || valores.suspeitos)
      console.log(
        `valores cron: ${valores.corrigidos} corrigido(s), ${valores.suspeitos} suspeito(s)`
      );
  } catch (erro) {
    console.log("valores cron: erro inesperado:", erro && erro.message);
  }
  try {
    const resultado = await expirarPedidosPixVencidos(env, agoraMs);
    if (resultado.expirados)
      console.log(`pix cron: ${resultado.expirados} pedido(s) expirado(s)`);
  } catch (erro) {
    console.log("pix cron: erro inesperado:", erro && erro.message);
  }
  // Limpeza do chat temporário: 1x por hora (primeiro ciclo da hora).
  try {
    if (agoraMs % (60 * 60 * 1000) < 5 * 60 * 1000) {
      const limpeza = await limparChatsAntigos(env, agoraMs);
      if (limpeza.mensagensApagadas)
        console.log(
          `chat cron: ${limpeza.mensagensApagadas} mensagem(ns) apagada(s) de ${limpeza.pedidosLimpos} pedido(s)`
        );
    }
  } catch (erro) {
    console.log("chat cron: erro inesperado:", erro && erro.message);
  }
}

const ultimoPushChat = new Map();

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

  // Chat: no máximo 1 aviso a cada 10s por pedido+autor neste isolate
  // (conversa rápida não vira enxurrada de push; o /notify não tem auth,
  // então isso também freia abuso simples).
  if (validacao.dados.evento === "chat_mensagem") {
    const chave = validacao.dados.pedidoId + "|" + validacao.dados.autor;
    const agora = Date.now();
    if (agora - (ultimoPushChat.get(chave) || 0) < 10000)
      return jsonResponse({ ok: true, evento: "chat_mensagem", limitado: true }, 200);
    ultimoPushChat.set(chave, agora);
    if (ultimoPushChat.size > 500) ultimoPushChat.clear();
  }

  // Sem o segredo cadastrado no Cloudflare: push desligado, site intacto.
  const envios = [];
  for (const payload of montarPayloads(validacao.dados))
    envios.push(await enviarPush(payload, env));
  const ok = envios.filter((e) => e.ok);
  if (!ok.length) {
    const primeiro = envios[0] || { erro: "onesignal_indisponivel" };
    const status = primeiro.erro === "push_nao_configurado" ? 503 : 502;
    return jsonResponse(
      { ok: false, erro: primeiro.erro, ...(primeiro.status ? { status: primeiro.status } : {}),
        ...(primeiro.detalhe ? { detalhe: primeiro.detalhe } : {}) },
      status
    );
  }
  return jsonResponse(
    {
      ok: true,
      evento: validacao.dados.evento,
      recipients: ok.reduce((soma, e) => soma + (Number(e.recipients) || 0), 0),
    },
    200
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/notify") return handleNotify(request, env);
    if (url.pathname === "/pix/criar") return handlePixCriar(request, env);
    if (url.pathname === "/pix/webhook") return handlePixWebhook(request, env);
    if (url.pathname === "/pix/status") return handlePixStatus(request, env);
    if (url.pathname === "/pix/config") return handlePixConfig(request, env);
    if (url.pathname === "/pedido/criar") return handlePedidoCriar(request, env);
    if (url.pathname.startsWith("/pedido/"))
      return jsonResponse({ ok: false, erro: "rota_nao_encontrada" }, 404);
    if (url.pathname.startsWith("/pix/"))
      return jsonResponse({ ok: false, erro: "rota_nao_encontrada" }, 404);
    // Todo o resto (páginas, manifest, sw.js, APKs) continua como asset
    // estático, servido exatamente como antes.
    if (env && env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  },
  // Cron Trigger (wrangler.toml): push automático de abertura/quase
  // fechando/fechamento para os clientes, conforme a config da loja, e
  // expiração dos pedidos Pix aguardando_pagamento vencidos (15 min).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(event, env));
  },
};
