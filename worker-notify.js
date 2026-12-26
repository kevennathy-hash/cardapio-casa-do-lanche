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
// MERCADO_PAGO_WEBHOOK_SECRET é OPCIONAL: se cadastrado (mesmo valor do
// painel do Mercado Pago), o webhook exige assinatura válida; sem ele, o
// webhook segue aceito porque a confirmação sempre reconsulta a API do MP.
//
// Login Google do cliente (app nativo): rotas /auth/google/* fazem o OAuth
// no servidor — GOOGLE_CLIENT_ID é público (var no wrangler.toml) e
// GOOGLE_CLIENT_SECRET é segredo só do Cloudflare. O id_token fica no
// Firestore (auth_sessoes/{sha256(state)}, 5 min, leitura única) até o app
// buscar em /auth/google/resultado e entrar no Firebase Auth com ele.
// Sem ID/segredo, as rotas respondem 503 login_google_nao_configurado e o
// resto do site/pedido sem login segue normal.
//
// Endurecimento (auditoria 21/12/2026): headers de segurança em tudo que o
// Worker serve, código/README fora do site (404), limite por IP nos
// endpoints públicos, /notify conferindo o pedido no Firestore antes de
// empurrar, loja aberta conferida no servidor em /pedido/criar, gravações
// Pix condicionais à versão lida (sem push duplicado nem cancelar pago),
// timeout em toda chamada externa e POST do navegador só com JSON e
// origem do próprio site (webhook do MP isento dessa última).

// App ID público do OneSignal (não é segredo; vai também nos APKs).
const ONESIGNAL_APP_ID = "7b029df6-5a61-4512-bb5f-b09917ec1bba";
const ONESIGNAL_URL = "https://api.onesignal.com/notifications";
// Canal urgente (heads-up): os APKs criam este canal NO CÓDIGO com
// importância alta, som e vibração na abertura. Na API do OneSignal, canal
// criado no app vai em existing_android_channel_id; android_channel_id é só
// para canal criado no painel do OneSignal (UUID) — mandar o id do app
// nesse campo faz o OneSignal recusar o envio inteiro.
const ANDROID_CHANNEL_ID = "casa_do_lanche_urgente";
// Canal novo (APKs cliente 1.9/Admin 1.8/Entregador 1.7+) com o toque
// aprovado em res/raw/casa_do_lanche_toque.mp3. Canal existente nao muda
// de som no Android, e aparelho com APK antigo nao tem este canal (push
// seria descartado): por isso o envio e em fan-out pela tag toque=1,
// que so o APK novo grava. Antigo recebe no canal urgente, como antes.
const ANDROID_CHANNEL_TOQUE_ID = "casa_do_lanche_toque";
const ANDROID_SOUND_TOQUE = "casa_do_lanche_toque";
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

// CSP compatível com as páginas atuais (script/style inline do arquivo
// único, SDK do Firebase no gstatic, fontes do Google, imagens base64 e
// fotos https do cardápio, Firestore/Auth do Google). 'unsafe-inline' é
// inevitável enquanto as páginas forem HTML único com script embutido;
// mesmo assim a CSP bloqueia script de outra origem, iframe de terceiros
// (frame-ancestors) e objetos embutidos. GPS e câmera liberados só para a
// própria origem (checkout e foto do cliente).
const CSP =
  "default-src 'self'; " +
  "script-src 'self' 'unsafe-inline' https://www.gstatic.com; " +
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
  "font-src 'self' data: https://fonts.gstatic.com; " +
  "img-src 'self' data: blob: https:; " +
  "connect-src 'self' https://firestore.googleapis.com " +
  "https://identitytoolkit.googleapis.com https://securetoken.googleapis.com " +
  "https://www.googleapis.com https://gen-lang-client-0007053652.firebaseapp.com; " +
  "frame-src https://gen-lang-client-0007053652.firebaseapp.com; " +
  "worker-src 'self'; manifest-src 'self'; media-src 'self' data: blob:; " +
  "object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

const HEADERS_SEGURANCA = {
  "Content-Security-Policy": CSP,
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Permissions-Policy":
    "geolocation=(self), camera=(self), microphone=(), payment=(), usb=()",
  "Strict-Transport-Security": "max-age=31536000",
};

// Aplica os headers de segurança sem tocar em corpo/status (assets
// inclusive: páginas, sw.js, manifest, versoes.json).
function comHeadersSeguranca(resposta) {
  const headers = new Headers(resposta.headers);
  for (const [nome, valor] of Object.entries(HEADERS_SEGURANCA))
    headers.set(nome, valor);
  const semCorpo = [204, 205, 304].includes(resposta.status);
  return new Response(semCorpo ? null : resposta.body, {
    status: resposta.status,
    statusText: resposta.statusText,
    headers,
  });
}

function jsonResponse(body, status, extraHeaders) {
  return comHeadersSeguranca(
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        // Resposta de API (Pix/notify/pedido) nunca em cache: QR, status e
        // confirmações são por pedido e mudam a cada minuto.
        "Cache-Control": "no-store",
        ...(extraHeaders || {}),
      },
    })
  );
}

// Arquivos do repositório que nunca são servidos pelo site (código-fonte,
// config de deploy e README com o desenho dos fluxos). O wrangler.toml
// manda essas rotas para o Worker primeiro; aqui elas viram 404.
const ARQUIVOS_BLOQUEADOS = new Set([
  "/worker-notify.js",
  "/worker-notify.js.map",
  "/wrangler.toml",
  "/wrangler.json",
  "/wrangler.jsonc",
  "/readme.md",
  "/firestore-regras-clientes.txt",
  "/.assetsignore",
  "/_headers",
  "/_redirects",
]);
function caminhoBloqueado(pathname) {
  const caminho = pathname.toLowerCase();
  return (
    ARQUIVOS_BLOQUEADOS.has(caminho) ||
    caminho.startsWith("/.git/") ||
    caminho === "/.git"
  );
}

// --- Limite por IP (memória do isolate) ------------------------------------
// Janela deslizante simples. É freio anti-spam, não garantia global: cada
// isolate/PoP tem a sua memória e o mapa zera quando o isolate recicla.
// Combinado com as conferências no Firestore, basta para tirar o abuso
// ilimitado sem captcha e sem punir a loja (limites folgados p/ IP
// compartilhado de operadora/Wi-Fi).
const janelasPorIp = new Map();
function ipDoRequest(request) {
  const cf = request.headers.get("cf-connecting-ip");
  if (cf && cf.trim()) return cf.trim();
  const xff = request.headers.get("x-forwarded-for");
  if (xff && xff.trim()) return xff.split(",")[0].trim();
  return "sem-ip";
}
// Retorna null se pode seguir, ou a resposta 429 pronta.
function limitarPorIp(request, rota, limite, janelaMs, agoraMs = Date.now()) {
  const chave = rota + "|" + ipDoRequest(request);
  const recentes = (janelasPorIp.get(chave) || []).filter(
    (t) => agoraMs - t < janelaMs
  );
  if (recentes.length >= limite) {
    janelasPorIp.set(chave, recentes);
    const retryAposSeg = Math.max(
      1,
      Math.ceil((janelaMs - (agoraMs - recentes[0])) / 1000)
    );
    return jsonResponse(
      { ok: false, erro: "limite_excedido" },
      429,
      { "Retry-After": String(retryAposSeg) }
    );
  }
  recentes.push(agoraMs);
  janelasPorIp.set(chave, recentes);
  if (janelasPorIp.size > 5000) {
    // Poda grosseira para o mapa não crescer sem fim num isolate longevo.
    for (const [k, v] of janelasPorIp)
      if (!v.length || agoraMs - v[v.length - 1] >= janelaMs)
        janelasPorIp.delete(k);
    if (janelasPorIp.size > 5000) janelasPorIp.clear();
  }
  return null;
}

// POST vindo do navegador (páginas/APKs): exige JSON de verdade e, quando
// Origin/Referer vêm no pedido, que sejam do próprio site — um site
// qualquer não dispara pedido/push a partir do navegador de um visitante.
// Sem Origin/Referer (app, curl, teste) passa: quem barra abuso aí é o
// limite por IP + conferência no banco. Webhook do MP é isento (chama de
// servidor para servidor e tem a própria assinatura opcional).
// Retorna null se pode seguir, ou a resposta de erro pronta.
function validarPostNavegador(request) {
  const tipo = (request.headers.get("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (tipo !== "application/json")
    return jsonResponse({ ok: false, erro: "content_type_invalido" }, 415);
  const origemPropria = new URL(request.url).origin;
  for (const nome of ["origin", "referer"]) {
    const valor = request.headers.get(nome);
    if (!valor) continue;
    let origem = "";
    try {
      origem = new URL(valor).origin;
    } catch {
      origem = "";
    }
    if (origem !== origemPropria)
      return jsonResponse({ ok: false, erro: "origem_invalida" }, 403);
  }
  return null;
}

// fetch externo com teto de tempo: Firestore/MP/OneSignal pendurados não
// seguram o pedido do cliente nem o cron. O relógio para quando os
// cabeçalhos chegam (a leitura do corpo segue livre).
async function fetchComTimeout(url, opcoes = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opcoes, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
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
// Fan-out do toque: aparelho novo (tag toque=1) recebe no canal com o
// som proprio; aparelho antigo (sem a tag) recebe no canal urgente de
// sempre. AND tem prioridade sobre OR nos filtros do OneSignal.
function comFanOutToque(base, filtrosBase) {
  const toque = { field: "tag", key: "toque", relation: "=", value: "1" };
  const semToque = { field: "tag", key: "toque", relation: "not_exists" };
  // Base já com AND (ex.: papel E sacola_id): condição do toque entra
  // uma vez no fim. Base simples/OR: comportamento de sempre.
  const juntar = (cond) => filtrosBase.some((f) => f.operator === "AND")
    ? [...filtrosBase, { operator: "AND" }, cond]
    : filtrosBase.flatMap((f, i) =>
        f.operator === "OR" ? [f] : [f, { operator: "AND" }, cond]);
  return [
    { ...base, existing_android_channel_id: ANDROID_CHANNEL_TOQUE_ID,
      android_sound: ANDROID_SOUND_TOQUE, filters: juntar(toque) },
    { ...base, existing_android_channel_id: ANDROID_CHANNEL_ID,
      filters: juntar(semToque) },
  ];
}

export function montarPayloads(dados) {
  const avisos = montarAviso(dados);
  return (Array.isArray(avisos) ? avisos : [avisos]).flatMap((aviso) => {
    const base = {
      app_id: ONESIGNAL_APP_ID,
      priority: 10,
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
    };
    // Cliente: tag unica pedido_id (legado) OU tag por pedido
    // pedido_<id>=1 (varios pedidos em andamento no mesmo aparelho).
    const filtros = aviso.tagKey === "pedido_id"
      ? [{ field: "tag", key: "pedido_id", relation: "=", value: aviso.tagValue },
         { operator: "OR" },
         { field: "tag", key: "pedido_" + aviso.tagValue, relation: "=", value: "1" }]
      : [{ field: "tag", key: aviso.tagKey, relation: "=", value: aviso.tagValue }];
    return comFanOutToque(base, filtros);
  });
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
// Chave web publica do Firebase (a mesma do site/APKs; nao e segredo).
const FIREBASE_API_KEY_PUBLICA = "AIzaSyDOVyVu9YqyAEolhgUUAP7AypGFvhDKOBQ";

// clienteUid so entra no pedido se vier com idToken valido do Firebase
// Auth: sem prova, qualquer aparelho amarrava pedido na conta de outra
// pessoa (aparecia nos "Meus pedidos" dela). Token invalido/expirado ou
// ausente = pedido segue como convidado, sem clienteUid.
async function uidVerificadoDoToken(idToken) {
  if (typeof idToken !== "string" || idToken.length < 100 || idToken.length > 4000)
    return "";
  try {
    const resp = await fetchComTimeout(
      "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" +
        FIREBASE_API_KEY_PUBLICA,
      { method: "POST", headers: { "Content-Type": "application/json" },
         body: JSON.stringify({ idToken }) }, 8000);
    if (!resp.ok) return "";
    const dados = await resp.json().catch(() => null);
    const uid = dados && Array.isArray(dados.users) && dados.users[0]
      ? dados.users[0].localId : "";
    return typeof uid === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(uid) ? uid : "";
  } catch { return ""; }
}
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

// Documento REST -> {id, dados, updateTime, name}. null se não for um
// documento. updateTime é a versão lida: gravação condicional usa ele como
// trava contra corrida webhook/cron/status (item 11 da auditoria).
export function parseDocumentoFirestore(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const nome = typeof doc.name === "string" ? doc.name : "";
  return {
    id: nome ? nome.split("/").pop() : "",
    dados: parseCamposFirestore(doc.fields),
    updateTime: typeof doc.updateTime === "string" ? doc.updateTime : null,
    name: nome || null,
  };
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

// Comprovante Pix gravado no pedido quando o pagamento confirma: valor
// pago (centavos), data/hora da confirmação, ID do pagamento/order, nome
// do pagador (quando a API do MP fornece) e método. Só entra campo com
// valor válido — pedido Pix antigo sem esses campos continua exibindo o
// selo "Pago no Pix" com o que tiver (total/pagoEm/pagamentoId).
export function extrairComprovantePix(pagamento, agoraMs = Date.now()) {
  const pag = pagamento && typeof pagamento === "object" ? pagamento : {};
  const transacao =
    pag.transactions && Array.isArray(pag.transactions.payments)
      ? pag.transactions.payments[0]
      : null;
  const comprovante = { pixMetodo: "pix" };

  const valor = Number(pag.transaction_amount);
  if (Number.isFinite(valor) && valor > 0)
    comprovante.pixValorPagoCentavos = Math.round(valor * 100);

  // Hora da confirmação: date_approved da API quando houver; senão o
  // instante em que o Worker confirmou (webhook/status/cron).
  const aprovadoMs = Date.parse(
    pag.date_approved || pag.dateApproved || pag.approved_date || ""
  );
  comprovante.pixConfirmadoEm = new Date(
    Number.isFinite(aprovadoMs) && aprovadoMs > 0 ? aprovadoMs : agoraMs
  );

  if (pag.id !== undefined && pag.id !== null && String(pag.id).trim())
    comprovante.pixPagamentoId = String(pag.id).trim().slice(0, 80);

  // Nome do pagador: payer da order/pagamento (first/last ou name).
  const pagador =
    (pag.payer && typeof pag.payer === "object" && pag.payer) ||
    (transacao && transacao.payer && typeof transacao.payer === "object" && transacao.payer) ||
    {};
  const nome = [pagador.first_name, pagador.last_name]
    .filter((parte) => typeof parte === "string" && parte.trim())
    .join(" ")
    .trim() || (typeof pagador.name === "string" ? pagador.name.trim() : "");
  if (nome)
    comprovante.pixPagadorNome = nome.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80);

  return comprovante;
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

    const comprovante = extrairComprovantePix(pag, agoraMs);

    if (p.status === "aguardando_pagamento" || p.status === "cancelado") {
      // Transição que libera o pedido (inclusive resgate de expirado que
      // pagou). É só aqui que os pushes saem — duplicado não repete.
      return {
        acao: "aprovado",
        atualizacoes: {
          status: "aguardando",
          pagamentoStatus: "pago",
          pagoEm: new Date(agoraMs),
          ...comprovante,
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
          ...comprovante,
          ...comPagamentoId,
        },
        pagamentoStatusFinal: "pago",
      };
    }
    if (
      p.pagamentoStatus === "pago" &&
      (!p.pixValorPagoCentavos || !p.pixConfirmadoEm || !p.pixPagamentoId)
    ) {
      // Pedido pago antes do comprovante existir: completa os campos na
      // próxima sincronização (webhook/status/cron), sem push novo.
      return {
        ...base,
        acao: "aprovado",
        atualizacoes: { ...comprovante, ...comPagamentoId },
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
  // token_uri só o oficial do Google: um segredo adulterado não aponta a
  // troca do JWT (assinado com a chave da conta) para servidor de terceiro.
  const tokenUri = "https://oauth2.googleapis.com/token";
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
    resp = await fetchComTimeout(conta.token_uri, {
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
    resp = await fetchComTimeout(urlPedidoFirestore(pedidoId), { headers });
  } catch {
    throw erroComCodigo("firestore_indisponivel", 502);
  }
  if (resp.status === 404) return null;
  if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
  const doc = await resp.json().catch(() => null);
  const parsed = parseDocumentoFirestore(doc);
  if (!parsed) throw erroComCodigo("firestore_indisponivel", 502);
  return { id: parsed.id || pedidoId, dados: parsed.dados, updateTime: parsed.updateTime };
}

// PATCH autenticado só dos campos informados (updateMask) + atualizadoEm.
// Com updateTime (versão lida), a gravação é CONDICIONAL: se webhook, cron
// e consulta de status decidirem ao mesmo tempo a partir da mesma leitura,
// só o primeiro grava; os outros recebem "conflito_versao", relêem e
// redecidem — sem push duplicado e sem cancelar pedido que acabou de pagar.
async function atualizarPedidoFirestore(
  pedidoId,
  atualizacoes,
  env,
  agoraMs = Date.now(),
  { updateTime = null } = {}
) {
  const campos = { ...atualizacoes, atualizadoEm: new Date(agoraMs) };
  const params = new URLSearchParams();
  for (const chave of Object.keys(campos)) params.append("updateMask.fieldPaths", chave);
  if (updateTime) params.set("currentDocument.updateTime", updateTime);
  const token = await obterTokenFirestore(env, agoraMs);
  let resp;
  try {
    resp = await fetchComTimeout(`${urlPedidoFirestore(pedidoId)}?${params.toString()}`, {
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
  if (!resp.ok) {
    // Precondition falhou = documento mudou desde a leitura.
    if (updateTime && [400, 409, 412].includes(resp.status))
      throw erroComCodigo("conflito_versao", 409);
    throw erroComCodigo("firestore_indisponivel", 502);
  }
  const doc = await resp.json().catch(() => null);
  return {
    campos,
    updateTime: doc && typeof doc.updateTime === "string" ? doc.updateTime : null,
  };
}

// Pedidos por status, paginando além dos 50 (cron não pode deixar fila
// para trás: expiração Pix, correção de valores e limpeza de chat).
// Ordena pelo mais antigo (criadoEmMs); isso pede índice composto
// status+criadoEmMs no Firestore — sem o índice a consulta ordenada falha
// e caímos para paginar por __name__ (sem índice novo, ordem qualquer,
// mas alcança todos até o teto de páginas). Criar o índice no console
// (status ASC, criadoEmMs ASC) deixa o cron sempre no caminho ordenado.
async function consultarPedidosPorStatus(
  env,
  statuses,
  { maxPaginas = 20, tamanhoPagina = 50, descendente = false } = {}
) {
  const token = await obterTokenFirestore(env);
  const where = {
    fieldFilter: {
      field: { fieldPath: "status" },
      op: "IN",
      value: {
        arrayValue: { values: statuses.map((s) => ({ stringValue: s })) },
      },
    },
  };
  const rodar = async (ordenadoPorData) => {
    const todos = [];
    let cursor = null;
    for (let pagina = 0; pagina < maxPaginas; pagina++) {
      const structuredQuery = {
        from: [{ collectionId: "pedidos" }],
        where,
        orderBy: ordenadoPorData
          ? [
              {
                field: { fieldPath: "criadoEmMs" },
                direction: descendente ? "DESCENDING" : "ASCENDING",
              },
              {
                field: { fieldPath: "__name__" },
                direction: descendente ? "DESCENDING" : "ASCENDING",
              },
            ]
          : [
              {
                field: { fieldPath: "__name__" },
                direction: descendente ? "DESCENDING" : "ASCENDING",
              },
            ],
        limit: tamanhoPagina,
      };
      if (cursor) structuredQuery.startAt = { values: cursor, before: false };
      let resp;
      try {
        resp = await fetchComTimeout(`${FIRESTORE_DOCUMENTS_URL}:runQuery`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ structuredQuery }),
        });
      } catch {
        throw erroComCodigo("firestore_indisponivel", 502);
      }
      if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
      const linhas = await resp.json().catch(() => []);
      const docs = (Array.isArray(linhas) ? linhas : [])
        .map((linha) => parseDocumentoFirestore(linha && linha.document))
        .filter((doc) => doc && doc.id && doc.name);
      for (const doc of docs)
        todos.push({
          id: doc.id,
          dados: doc.dados,
          updateTime: doc.updateTime,
          name: doc.name,
        });
      if (docs.length < tamanhoPagina) break;
      const ultimo = docs[docs.length - 1];
      cursor = ordenadoPorData
        ? [
            {
              integerValue: String(
                Math.round(Number(ultimo.dados.criadoEmMs) || 0)
              ),
            },
            { referenceValue: ultimo.name },
          ]
        : [{ referenceValue: ultimo.name }];
    }
    return todos;
  };
  try {
    return await rodar(true);
  } catch (erro) {
    // Sem índice composto a ordenada é recusada: pagina por nome mesmo.
    console.log("cron: consulta ordenada falhou, paginando por nome");
    return rodar(false);
  }
}

// Pedidos aguardando_pagamento (para o cron expirar os vencidos).
async function consultarPedidosAguardandoPagamento(env) {
  return consultarPedidosPorStatus(env, ["aguardando_pagamento"]);
}

// --- Mercado Pago -------------------------------------------------------------

// Cache curtíssimo (3s) + deduplicação de consultas simultâneas ao MP:
// rajada de /pix/status, webhook e cron sobre a mesma cobrança vira uma
// consulta só, sem atrasar a confirmação (o polling do cliente é de 5s e
// a sincronização é idempotente). Erro não entra no cache.
const cacheConsultaMp = new Map(); // id -> {expiraEmMs, pagamento}
const consultaMpEmAndamento = new Map(); // id -> Promise
async function consultarPagamentoMercadoPago(pagamentoId, env) {
  const id = String(pagamentoId);
  const agoraMs = Date.now();
  const emCache = cacheConsultaMp.get(id);
  if (emCache && emCache.expiraEmMs > agoraMs) return emCache.pagamento;
  if (consultaMpEmAndamento.has(id)) return consultaMpEmAndamento.get(id);
  const promessa = (async () => {
    const ehOrder = id.startsWith("ORD");
    let resp;
    try {
      resp = await fetchComTimeout(
        `${ehOrder ? MERCADO_PAGO_ORDERS_URL : MERCADO_PAGO_PAYMENTS_URL}/${encodeURIComponent(id)}`,
        { headers: { Authorization: `Bearer ${tokenMercadoPago(env)}` } }
      );
    } catch {
      throw erroComCodigo("mercado_pago_indisponivel", 502);
    }
    if (!resp.ok) throw erroComCodigo("mercado_pago_indisponivel", 502);
    const dados = await resp.json();
    const pagamento = ehOrder ? normalizarOrderMercadoPago(dados) : dados;
    cacheConsultaMp.set(id, { expiraEmMs: Date.now() + 3000, pagamento });
    if (cacheConsultaMp.size > 500) cacheConsultaMp.clear();
    return pagamento;
  })();
  consultaMpEmAndamento.set(id, promessa);
  try {
    return await promessa;
  } finally {
    consultaMpEmAndamento.delete(id);
  }
}

async function criarPagamentoMercadoPago(payload, pedidoId, env) {
  let resp;
  try {
    resp = await fetchComTimeout(MERCADO_PAGO_ORDERS_URL, {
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

// Aplica a decisão de sincronização: grava no Firestore (condicional à
// versão lida) e dispara os pushes da transição — só quem vence a gravação
// empurra, então webhook+status+cron simultâneos não duplicam o aviso.
// Em conflito de versão, relê o pedido e redecide (a transição pode já ter
// sido feita pelo outro caminho). Falha de push não desfaz nada.
async function sincronizarPedidoComPagamento({
  pedidoId,
  pedido,
  pagamento,
  env,
  agoraMs,
  updateTime = null,
}) {
  let atual = pedido;
  let versao = updateTime;
  let decisao = decidirSincronizacaoPix({ pedido: atual, pagamento, agoraMs });
  for (let tentativa = 0; decisao.atualizacoes && tentativa < 3; tentativa++) {
    try {
      const gravado = await atualizarPedidoFirestore(
        pedidoId,
        decisao.atualizacoes,
        env,
        agoraMs,
        { updateTime: versao }
      );
      atual = { ...atual, ...decisao.atualizacoes };
      versao = gravado.updateTime || versao;
      break;
    } catch (erro) {
      if (!erro || erro.codigo !== "conflito_versao" || tentativa === 2) throw erro;
      const registro = await lerPedidoFirestore(pedidoId, env, { exigirAuth: true });
      if (!registro) throw erroComCodigo("firestore_indisponivel", 502);
      atual = registro.dados;
      versao = registro.updateTime;
      decisao = decidirSincronizacaoPix({ pedido: atual, pagamento, agoraMs });
      // Outra via já fez a transição: decisão nova vem sem push.
      if (!decisao.atualizacoes) break;
    }
  }
  // Pix confirmado e pedido liberado para a loja: baixa o estoque
  // (idempotente). O corte de data é ignorado na transição que libera
  // (pedido criado antes da função, pago depois, também baixa); em
  // sincronização repetida de pedido antigo já pago, o corte protege.
  if (
    decisao.pushAdmin ||
    (atual.status === "aguardando" && atual.pagamentoStatus === "pago")
  )
    await aplicarEstoquePedido(pedidoId, env, "baixa", agoraMs, {
      ignorarCorte: !!decisao.pushAdmin,
    });
  // Cobrança recusada/cancelada no MP cancela o pedido: se um dia ele
  // tiver baixado (não é o fluxo normal), devolve.
  if (atual.status === "cancelado")
    await aplicarEstoquePedido(pedidoId, env, "devolucao", agoraMs);
  const numero = numeroValido(atual.numero);
  if (decisao.pushAdmin) {
    const r = await enviarPayloads(
      montarPayloads({ evento: "pedido_novo", pedidoId, numero, status: "", tipo: "" }),
      env
    );
    if (!r.ok) console.log("pix: push pedido_novo falhou:", JSON.stringify(r));
  }
  if (decisao.pushClienteConfirmado) {
    const r = await enviarPayloads(
      montarPayloads({ evento: "pagamento_confirmado", pedidoId, numero, status: "", tipo: "" }),
      env
    );
    if (!r.ok) console.log("pix: push pagamento_confirmado falhou:", JSON.stringify(r));
  }
  return { decisao, pedido: atual, updateTime: versao };
}

// Expira o pedido se estiver aguardando_pagamento e vencido. Gravação
// condicional: se o pagamento caiu no meio do caminho (webhook liberou o
// pedido), o conflito faz reler e NÃO cancelar pedido pago.
async function expirarPedidoSeVencido({ pedidoId, pedido, env, agoraMs, updateTime = null }) {
  let atual = pedido;
  let versao = updateTime;
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    if (!decidirExpiracaoPix(atual, agoraMs).expirado)
      return { expirou: false, pedido: atual, updateTime: versao };
    const atualizacoes = atualizacoesExpiracaoPix(atual, agoraMs);
    if (!atualizacoes) return { expirou: false, pedido: atual, updateTime: versao };
    try {
      const gravado = await atualizarPedidoFirestore(pedidoId, atualizacoes, env, agoraMs, {
        updateTime: versao,
      });
      return {
        expirou: true,
        pedido: { ...atual, ...atualizacoes },
        updateTime: gravado.updateTime || versao,
      };
    } catch (erro) {
      if (!erro || erro.codigo !== "conflito_versao" || tentativa === 2) throw erro;
      const registro = await lerPedidoFirestore(pedidoId, env, { exigirAuth: true });
      if (!registro) throw erroComCodigo("firestore_indisponivel", 502);
      atual = registro.dados;
      versao = registro.updateTime;
    }
  }
  return { expirou: false, pedido: atual, updateTime: versao };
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
  for (const { id, dados, updateTime } of pedidos) {
    try {
      if (!decidirExpiracaoPix(dados, agoraMs).expirado) continue;
      let atual = dados;
      let versao = updateTime;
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
          updateTime: versao,
        });
        atual = sync.pedido;
        versao = sync.updateTime;
      }
      const resultado = await expirarPedidoSeVencido({
        pedidoId: id,
        pedido: atual,
        env,
        agoraMs,
        updateTime: versao,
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
  // Resposta mínima: só o que a página usa. Sem pagamentoId/ticketUrl —
  // ID de cobrança na mão de estranho vira oráculo no MP.
  return {
    ok: true,
    pedidoId,
    numero: pedido.numero || null,
    total: Number.isFinite(pedido.total) ? pedido.total : null,
    status: pedido.status || null,
    pagamentoStatus: pedido.pagamentoStatus || null,
    qrCode: qr.qrCode,
    qrCodeBase64: qr.qrCodeBase64,
    expiraEmMs,
    expirado,
  };
}

function handlePixConfig(request, env) {
  if (request.method !== "GET")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405, { Allow: "GET" });
  const limite = limitarPorIp(request, "pix_config", 60, 60 * 1000);
  if (limite) return limite;
  // Só o booleano: nenhum segredo ou pista de qual falta.
  return jsonResponse(
    { ok: true, pixDisponivel: pixConfigurado(env), expiracaoMinutos: 15 },
    200
  );
}

// Item 13: cobrança Pix nunca nasce de total não conferido. Pedido criado
// por fora do servidor (fallback direto, valorValidado != true) tem os
// valores recalculados do cardápio e gravados ANTES de cobrar; se não der
// para recalcular (item sumiu/esgotou/abaixo do mínimo), recusa cobrar.
// Se já existe cobrança com total divergente do oficial, não libera nem
// cobra de novo: marca valorSuspeito para revisão manual da loja.
async function conferirValoresAntesDoPix(pedidoId, pedido, updateTime, env, agoraMs) {
  if (pedido.valorValidado === true) return { pedido, updateTime };
  const cardapio = await lerCardapioFirestore(env);
  if (!cardapio) throw erroComCodigo("firestore_indisponivel", 502);
  const valores = recalcularValoresPedido(
    pedido.itens,
    pedido.tipo === "retirada" ? "retirada" : "entrega",
    cardapio.produtos,
    cardapio.config,
    { maioneseOpcional: true }
  );
  if (!valores.ok) throw erroComCodigo("valores_nao_conferidos", 422);
  if (pedido.pagamentoId && valores.total !== Math.round(Number(pedido.total) || 0)) {
    try {
      await atualizarPedidoFirestore(
        pedidoId,
        { valorSuspeito: true },
        env,
        agoraMs,
        { updateTime }
      );
    } catch {
      // Marcar é só sinalização; a recusa abaixo é o que protege.
    }
    throw erroComCodigo("valores_nao_conferidos", 409);
  }
  const correcao = {
    itens: valores.itens,
    subtotal: valores.subtotal,
    taxa: valores.taxa,
    total: valores.total,
    valorValidado: true,
    origemValores: "servidor",
  };
  try {
    const gravado = await atualizarPedidoFirestore(pedidoId, correcao, env, agoraMs, {
      updateTime,
    });
    return { pedido: { ...pedido, ...correcao }, updateTime: gravado.updateTime || updateTime };
  } catch (erro) {
    if (erro && erro.codigo === "conflito_versao") {
      const registro = await lerPedidoFirestore(pedidoId, env, { exigirAuth: true });
      if (registro && registro.dados.valorValidado === true)
        return { pedido: registro.dados, updateTime: registro.updateTime };
    }
    throw erroComCodigo("firestore_indisponivel", 502);
  }
}

async function handlePixCriar(request, env) {
  if (request.method !== "POST")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405, { Allow: "POST" });
  const invalido = validarPostNavegador(request);
  if (invalido) return invalido;
  const limite = limitarPorIp(request, "pix_criar", 10, 60 * 1000);
  if (limite) return limite;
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
  let versao = registro.updateTime;

  if (pedido.status !== "aguardando_pagamento" && pedido.status !== "cancelado")
    return jsonResponse({ ok: false, erro: "status_invalido" }, 409);
  if (pedido.pagamento !== "pix" && pedido.formaPagamento !== "pix")
    return jsonResponse({ ok: false, erro: "pagamento_nao_pix" }, 409);
  // Total não conferido não vira cobrança (recalcula ou recusa).
  try {
    const conferido = await conferirValoresAntesDoPix(
      pedidoId,
      pedido,
      versao,
      env,
      agoraMs
    );
    pedido = conferido.pedido;
    versao = conferido.updateTime;
  } catch (erro) {
    return jsonResponse(
      { ok: false, erro: (erro && erro.codigo) || "valores_nao_conferidos" },
      (erro && erro.status) || 422
    );
  }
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
        updateTime: versao,
      });
      pedido = sync.pedido;
      versao = sync.updateTime;
    } catch {
      return jsonResponse({ ok: false, erro: "firestore_indisponivel" }, 502);
    }
    if (pedido.status === "aguardando" && pedido.pagamentoStatus === "pago")
      return jsonResponse(dadosRespostaPix(pedidoId, pedido, pagamento, agoraMs), 200);
    if (pedido.status === "cancelado") {
      const recusado =
        pedido.pagamentoStatus === "recusado" || pedido.pagamentoStatus === "cancelado";
      return jsonResponse(
        { ok: false, erro: recusado && !expirado ? "pagamento_recusado" : "pedido_expirado" },
        recusado && !expirado ? 409 : 410
      );
    }
    if (expirado) {
      try {
        await expirarPedidoSeVencido({ pedidoId, pedido, env, agoraMs, updateTime: versao });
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
      await expirarPedidoSeVencido({ pedidoId, pedido, env, agoraMs, updateTime: versao });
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
      agoraMs,
      { updateTime: versao }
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
        updateTime: versao,
      });
      pedido = sync.pedido;
      versao = sync.updateTime;
    } catch {
      console.log(`pix: sincronizacao imediata falhou para ${pedidoId} (webhook sincroniza)`);
    }
  }
  return jsonResponse(dadosRespostaPix(pedidoId, pedido, pagamento, agoraMs), 200);
}

// Assinatura do webhook do Mercado Pago (x-signature: ts=...,v1=<hmac>).
// Só é exigida se MERCADO_PAGO_WEBHOOK_SECRET estiver cadastrado na
// Cloudflare (mesmo valor mostrado no painel do MP ao configurar o
// webhook). Sem o segredo, retorna true e a proteção continua sendo a
// reconsulta à API do MP — nunca confiamos no corpo. Para ligar: copiar a
// "assinatura secreta" do painel do MP para o segredo na Cloudflare; a
// partir daí webhook sem assinatura válida recebe 401 e o MP reenvia.
async function assinaturaWebhookValida(request, env, pagamentoId, url) {
  const segredo =
    env && typeof env.MERCADO_PAGO_WEBHOOK_SECRET === "string"
      ? env.MERCADO_PAGO_WEBHOOK_SECRET.trim()
      : "";
  if (!segredo) return true;
  const assinatura = request.headers.get("x-signature") || "";
  const partes = {};
  for (const trecho of assinatura.split(",")) {
    const [chave, ...resto] = trecho.split("=");
    if (chave && resto.length) partes[chave.trim()] = resto.join("=").trim();
  }
  const ts = partes.ts || "";
  const v1 = (partes.v1 || "").toLowerCase();
  if (!ts || !/^[0-9a-f]{64}$/.test(v1)) return false;
  const requestId = request.headers.get("x-request-id") || "";
  const idBruto = url.searchParams.get("data.id") || pagamentoId || "";
  // Manifesto oficial do MP; id alfanumérico entra em minúsculas na
  // assinatura deles — aceitamos as duas grafias para não recusar webhook
  // legítimo por caixa de letra (o HMAC continua sendo a trava).
  const manifestos = new Set();
  for (const id of [idBruto, idBruto.toLowerCase()]) {
    manifestos.add(
      requestId
        ? `id:${id};request-id:${requestId};ts:${ts};`
        : `id:${id};ts:${ts};`
    );
  }
  const chave = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(segredo),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  for (const manifesto of manifestos) {
    const mac = await crypto.subtle.sign(
      "HMAC",
      chave,
      new TextEncoder().encode(manifesto)
    );
    const hex = [...new Uint8Array(mac)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    // Comparação em tempo constante.
    let diferente = hex.length ^ v1.length;
    for (let i = 0; i < Math.min(hex.length, v1.length); i++)
      diferente |= hex.charCodeAt(i) ^ v1.charCodeAt(i);
    if (diferente === 0) return true;
  }
  return false;
}

async function handlePixWebhook(request, env) {
  if (request.method !== "POST")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405, { Allow: "POST" });
  const limite = limitarPorIp(request, "pix_webhook", 180, 60 * 1000);
  if (limite) return limite;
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
    return jsonResponse({ ok: true }, 200);
  if (!evento.pagamentoId)
    return jsonResponse({ ok: false, erro: "pagamento_id_invalido" }, 400);
  if (!(await assinaturaWebhookValida(request, env, evento.pagamentoId, url))) {
    console.log("pix webhook: assinatura invalida, recusado");
    return jsonResponse({ ok: false, erro: "assinatura_invalida" }, 401);
  }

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
    return jsonResponse({ ok: true }, 200);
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
    return jsonResponse({ ok: true }, 200);
  }

  try {
    const sync = await sincronizarPedidoComPagamento({
      pedidoId,
      pedido: registro.dados,
      pagamento,
      env,
      agoraMs,
      updateTime: registro.updateTime,
    });
    if (sync.decisao.acao === "valor_divergente" || sync.decisao.acao === "metodo_invalido")
      console.log(`pix webhook: ${sync.decisao.acao} no pedido ${pedidoId}, revisao manual`);
    // Resposta mínima: o MP só precisa do 200; estado do pedido não vaza.
    return jsonResponse({ ok: true }, 200);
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
  // Polling do cliente é a cada 5s (12/min): limite folgado p/ IP
  // compartilhado, mas rajada de consulta/oráculo bate no teto.
  const limite = limitarPorIp(request, "pix_status", 90, 60 * 1000);
  if (limite) return limite;
  if (request.method === "POST") {
    const invalido = validarPostNavegador(request);
    if (invalido) return invalido;
  }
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
  let versao = registro.updateTime;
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
        updateTime: versao,
      });
      pedido = sync.pedido;
      versao = sync.updateTime;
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
      const resultado = await expirarPedidoSeVencido({ pedidoId, pedido, env, agoraMs, updateTime: versao });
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
// Chave de idempotência: opcional (cliente atual já manda), mas se vier tem
// que ter tamanho/formato de chave de verdade — curta demais vira chute.
const CHAVE_CLIENTE_RE = /^[A-Za-z0-9_-]{16,64}$/;
// Tetos de sanidade (centavos): lanche de bairro não passa disso; valor
// acima é erro de cadastro ou abuso, e recusar protege os dois lados.
const PRECO_ITEM_MAX_CENTAVOS = 50000; // R$ 500 por item
const TOTAL_PEDIDO_MAX_CENTAVOS = 200000; // R$ 2.000 por pedido
const TROCO_MAX_CENTAVOS = 100000; // troco para até R$ 1.000
const QTD_TOTAL_MAX = 200; // unidades somadas no pedido

// Recalcula os itens com os preços oficiais. produtos: mapa id -> dados do
// documento em cardapio_produtos. Retorna {ok, itens, subtotal} ou
// {ok:false, erro, produtoId}.
// Maionese: escolha obrigatória SÓ nos lanches que levam maionese
// (hambúrguer, cachorro-quente e futuros lanches do tipo). Bebida, suco,
// macarronada e batata NUNCA pedem maionese. Sem custo: não muda o preço.
export function produtoTemMaionese(produto, id) {
  if (!produto || produto.cat !== "lanches") return false;
  const nome = String(produto.name || "").toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const desc = String(produto.desc || "").toLowerCase();
  if (/macarronada|batata|suco|refrigerante|bebida/.test(nome)) return false;
  if (id === "hamburguer" || id === "cachorro-quente") return true;
  return /hamburg|cachorro|sanduiche|lanche|x-burguer|xburguer/.test(nome) ||
    desc.includes("maionese");
}
export const MAIONESES = ["caseira", "tradicional"];

export function recalcularItensPedido(itensRaw, produtos, opts) {
  if (!Array.isArray(itensRaw) || !itensRaw.length || itensRaw.length > 50)
    return { ok: false, erro: "itens_invalidos" };
  const qtdPorProduto = {};
  const itens = [];
  let subtotal = 0;
  let qtdTotal = 0;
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
    // opts.maioneseOpcional: conferência de pedido antigo/fallback (cron,
    // pré-Pix) não pode travar por falta da escolha nova; a criação pelo
    // /pedido/criar é estrita. Valor inválido nunca é gravado.
    let maionese = typeof bruto.maionese === "string"
      ? bruto.maionese.trim().toLowerCase() : "";
    if (produtoTemMaionese(produto, id)) {
      if (!MAIONESES.includes(maionese)) {
        if (!(opts && opts.maioneseOpcional))
          return { ok: false, erro: "maionese_invalida", produtoId: id };
        maionese = "";
      }
    } else maionese = "";
    const preco = Math.round(Number(produto.price));
    // Preço 0 ou absurdo é cadastro errado: não vende de graça nem cobra
    // fortuna — a loja corrige o preço no Admin.
    if (!Number.isFinite(preco) || preco <= 0 || preco > PRECO_ITEM_MAX_CENTAVOS)
      return { ok: false, erro: "preco_invalido", produtoId: id };
    qtdTotal += qtd;
    if (qtdTotal > QTD_TOTAL_MAX) return { ok: false, erro: "itens_invalidos" };
    qtdPorProduto[id] = (qtdPorProduto[id] || 0) + qtd;
    // Sem controle: stock nulo/ausente/vazio (site) ou negativo (Admin
    // nativo grava -1 quando o campo fica vazio).
    const estoque = estoqueControladoValor(produto.stock);
    if (estoque !== null && qtdPorProduto[id] > estoque)
      return { ok: false, erro: "item_esgotado", produtoId: id };
    itens.push({
      id,
      nome: String(produto.name || id).slice(0, 120),
      qtd,
      preco,
      sabor,
      maionese,
    });
    subtotal += preco * qtd;
  }
  return { ok: true, itens, subtotal };
}

// Valores oficiais a partir dos itens recalculados + config da loja.
// Retirada não paga taxa nem tem pedido mínimo.
export function recalcularValoresPedido(itensRaw, tipo, produtos, config, opts) {
  const recalc = recalcularItensPedido(itensRaw, produtos, opts);
  if (!recalc.ok) return recalc;
  const entrega = tipo === "entrega";
  const taxa = entrega ? Math.max(0, Math.round(Number(config.deliveryFee) || 0)) : 0;
  const minimo = Math.max(0, Math.round(Number(config.minOrder) || 0));
  if (entrega && minimo > 0 && recalc.subtotal < minimo)
    return { ok: false, erro: "abaixo_minimo", minimo, subtotal: recalc.subtotal };
  const total = recalc.subtotal + taxa;
  if (total > TOTAL_PEDIDO_MAX_CENTAVOS)
    return { ok: false, erro: "total_acima_limite", subtotal: recalc.subtotal };
  return {
    ok: true,
    itens: recalc.itens,
    subtotal: recalc.subtotal,
    taxa,
    total,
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
  // GPS só número de verdade (null/""/true não viram coordenada) e nunca
  // 0,0 — esse é o "sem GPS" disfarçado, entrega no meio do oceano.
  const coordenada = (v) =>
    typeof v === "number" && Number.isFinite(v)
      ? v
      : typeof v === "string" && v.trim() && Number.isFinite(Number(v))
        ? Number(v)
        : NaN;
  const latitude = coordenada(body.latitude);
  const longitude = coordenada(body.longitude);
  const temGps =
    tipo === "entrega" &&
    Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
    Number.isFinite(longitude) && Math.abs(longitude) <= 180 &&
    !(latitude === 0 && longitude === 0);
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
    if (
      !Number.isFinite(trocoPara) ||
      trocoPara < valores.total ||
      trocoPara > TROCO_MAX_CENTAVOS
    )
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
  // Formato declarado não basta: confere a assinatura real do arquivo no
  // começo do base64 (JPEG /9j/, PNG iVBOR..., WebP RIFF....WEBP). Foto
  // que não confere é descartada, o pedido segue sem ela.
  const fotoConfere =
    /^data:image\/jpeg;base64,\/9j\//.test(foto) ||
    /^data:image\/png;base64,iVBORw0KGgo/.test(foto) ||
    /^data:image\/webp;base64,UklGR.{4}V0VCUA/.test(foto);
  if (foto && foto.length <= 60000 && FOTO_CLIENTE_RE.test(foto) && fotoConfere)
    pedido.fotoCliente = foto;
  if (temGps) {
    pedido.latitude = latitude;
    pedido.longitude = longitude;
    const precisao = Number(body.precisaoGps);
    if (Number.isFinite(precisao) && precisao >= 0 && precisao <= 10000)
      pedido.precisaoGps = precisao;
  }
  const chave = typeof body.chaveCliente === "string" ? body.chaveCliente.trim() : "";
  if (CHAVE_CLIENTE_RE.test(chave)) pedido.chaveCliente = chave;
  // Cliente logado (Google/Firebase Auth): uid + telefone/WhatsApp vão no
  // pedido p/ a loja identificar e falar com ele. Opcionais — sem login o
  // pedido segue igual; valor fora do formato é descartado (não recusa a
  // venda por causa de um campo de identificação).
  const clienteUid = typeof body.clienteUid === "string" ? body.clienteUid.trim() : "";
  if (/^[A-Za-z0-9_-]{1,128}$/.test(clienteUid)) pedido.clienteUid = clienteUid;
  const telefone = typeof body.telefone === "string" ? body.telefone.trim() : "";
  if (telefone.length <= 20 && /^[0-9+() -]+$/.test(telefone) && /\d/.test(telefone))
    pedido.telefone = telefone;
  return { ok: true, pedido, valores };
}

// Lê cardápio + config com a conta de serviço (listar a coleção sem auth
// é negado pelas regras atuais; get de documento público funciona, list não).
// null se falhar.
async function lerCardapioFirestore(env) {
  let resp;
  try {
    const token = await obterTokenFirestore(env);
    resp = await fetchComTimeout(`${FIRESTORE_DOCUMENTS_URL}/cardapio_produtos?pageSize=300`, {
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
  const produtosMeta = {};
  let config = null;
  for (const doc of docs) {
    const parsed = parseDocumentoFirestore(doc);
    if (!parsed || !parsed.id) continue;
    if (parsed.id === "config-loja") config = parseConfigLoja(doc.fields);
    else {
      produtos[parsed.id] = parsed.dados;
      produtosMeta[parsed.id] = { updateTime: parsed.updateTime, name: parsed.name };
    }
  }
  return { produtos, produtosMeta, config: config || parseConfigLoja(null) };
}

async function buscarPedidoPorChave(chave, env) {
  const token = await obterTokenFirestore(env);
  let resp;
  try {
    resp = await fetchComTimeout(`${FIRESTORE_DOCUMENTS_URL}:runQuery`, {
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

// ID determinístico a partir da chave de idempotência: dois retries
// simultâneos tentam criar o MESMO documento e só um vence (o outro lê o
// que já existe) — sem duplicar pedido em corrida de rede/toque duplo.
async function idPedidoDaChave(chave) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode("casa-do-lanche-pedido:" + chave)
  );
  const hex = [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return "ped" + hex.slice(0, 32);
}

async function criarPedidoFirestore(pedido, env, agoraMs = Date.now(), chave = "") {
  const numero = "CL-" + String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  const documento = {
    ...pedido,
    numero,
    criadoEm: new Date(agoraMs),
    criadoEmMs: agoraMs,
    atualizadoEm: new Date(agoraMs),
    historico: [{ status: pedido.status, em: agoraMs }],
  };
  const documentId = chave
    ? await idPedidoDaChave(chave)
    : [...crypto.getRandomValues(new Uint8Array(20))]
        .map((b) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[b % 62])
        .join("");
  const token = await obterTokenFirestore(env, agoraMs);
  let resp;
  try {
    resp = await fetchComTimeout(
      `${FIRESTORE_DOCUMENTS_URL}/pedidos?documentId=${encodeURIComponent(documentId)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ fields: codificarCamposFirestore(documento) }),
      }
    );
  } catch {
    throw erroComCodigo("firestore_indisponivel", 502);
  }
  if (resp.status === 409) {
    // Retry simultâneo perdeu a corrida: devolve o pedido que já existe.
    const existente = await lerPedidoFirestore(documentId, env, { exigirAuth: true });
    if (existente)
      return {
        id: existente.id,
        numero: numeroValido(existente.dados.numero),
        documento: existente.dados,
        jaExistia: true,
      };
    throw erroComCodigo("firestore_indisponivel", 502);
  }
  if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
  const doc = await resp.json().catch(() => null);
  const parsed = parseDocumentoFirestore(doc);
  if (!parsed || !parsed.id) throw erroComCodigo("firestore_indisponivel", 502);
  return { id: parsed.id, numero, documento, jaExistia: false };
}

async function handlePedidoCriar(request, env) {
  if (request.method !== "POST")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405, { Allow: "POST" });
  const invalido = validarPostNavegador(request);
  if (invalido) return invalido;
  // Anti-spam por IP (NÃO é o limite por aparelho 3/5 que o dono adiou):
  // 20 pedidos em 10 min por IP segura script sem travar família/Wi-Fi da
  // loja nem IP compartilhado de operadora num horário de pico.
  const limite = limitarPorIp(request, "pedido_criar", 20, 10 * 60 * 1000);
  if (limite) return limite;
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
    if (
      body &&
      body.chaveCliente !== undefined &&
      body.chaveCliente !== null &&
      body.chaveCliente !== "" &&
      !CHAVE_CLIENTE_RE.test(chave)
    )
      return jsonResponse({ ok: false, erro: "chave_invalida" }, 400);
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
    // Loja aberta conferida NO SERVIDOR (dia/horário/pausa da config do
    // Admin, fuso America/Sao_Paulo) — a trava da tela sozinha não segura
    // script nem relógio do aparelho errado. 409 faz a página tratar como
    // recusa definitiva (sem cair na criação direta de reserva). Para
    // testar fora de hora: abrir a loja no Admin (horário/pausa) ou ligar
    // o modo teste/manual na config (testMode/manualOpen). Retry de pedido
    // já criado (chave acima) continua devolvendo o mesmo pedido mesmo se
    // a loja fechou no meio.
    const estadoLoja = lojaAberta(cardapio.config);
    if (!estadoLoja.aberta)
      return jsonResponse(
        {
          ok: false,
          erro: estadoLoja.motivo === "pausada" ? "loja_pausada" : "loja_fechada",
          mensagem:
            estadoLoja.motivo === "pausada"
              ? "A loja está pausada agora e não está recebendo pedidos."
              : "A loja está fechada agora. Volte no horário de funcionamento.",
        },
        409
      );
    // Estoque: conferido no recálculo e BAIXADO quando o pedido fica
    // visível para a loja (dinheiro: logo após criar, abaixo; Pix: só
    // quando o pagamento confirma). Recusa/cancelamento depois da baixa
    // devolve as unidades (reconciliação no cron). Ver seção de estoque.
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
    // clienteUid do corpo nao vale sem prova: so o uid do idToken
    // conferido no Firebase Auth entra no documento.
    const uidVerificado = await uidVerificadoDoToken(body.clienteIdToken);
    if (uidVerificado) montado.pedido.clienteUid = uidVerificado;
    else delete montado.pedido.clienteUid;
    const criado = await criarPedidoFirestore(montado.pedido, env, Date.now(), chave);
    // Dinheiro já nasce visível para a loja: baixa o estoque agora
    // (idempotente; se falhar, a reconciliação do cron baixa depois).
    // Pix (aguardando_pagamento) NÃO baixa aqui — só quando pagar.
    if (montado.pedido.status === "aguardando")
      await aplicarEstoquePedido(criado.id, env, "baixa", Date.now(), {
        ignorarCorte: true,
      });
    if (criado.jaExistia)
      return jsonResponse(
        {
          ok: true,
          id: criado.id,
          numero: criado.numero,
          subtotal: criado.documento.subtotal,
          taxa: criado.documento.taxa,
          total: criado.documento.total,
          itens: criado.documento.itens,
          status: criado.documento.status,
          repetido: true,
        },
        200
      );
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

// ---------------------------------------------------------------------------
// Baixa automática de estoque (2026-12-23, pedido do Keven).
//
// Quando o pedido fica VISÍVEL para a loja, as unidades dos produtos com
// controle de estoque são descontadas:
//   - dinheiro: logo após a criação em /pedido/criar;
//   - Pix: só quando o pagamento confirma e o pedido é liberado
//     (sincronizarPedidoComPagamento) — Pix não pago nunca baixa.
// Se o pedido for recusado/cancelado DEPOIS da baixa, as unidades voltam.
// A recusa acontece por escrita direta do Admin (site/nativo) no
// Firestore, então a devolução é garantida pela reconciliação no cron
// (a cada 5 min), que também baixa qualquer pedido visível que tenha
// escapado da baixa imediata (falha de rede, fallback direto do cliente).
//
// Idempotência: flags no pedido (estoqueBaixado/estoqueDevolvido) +
// gravação atômica via :commit do Firestore — a flag do pedido (com
// trava de versão updateTime) e os incrementos nos produtos vão na MESMA
// transação: ou grava tudo, ou nada. Retry/webhook duplicado relê, vê a
// flag e não baixa de novo. O estoque nunca fica negativo: a baixa é
// limitada ao estoque atual lido (com trava de versão do produto) e a
// quantidade realmente baixada fica em estoqueBaixadoItens, que é o que
// a devolução repõe.
// ---------------------------------------------------------------------------

// Pedidos criados antes deste instante são de antes da baixa automática:
// a reconciliação NÃO baixa retroativamente (senão pedidos antigos já
// entregues esvaziariam o estoque). Baixa imediata (dinheiro recém-criado
// e Pix que acabou de confirmar) ignora o corte.
const ESTOQUE_BAIXA_DESDE_MS = 1798041331386; // 2026-12-23 12:55 -03
const STATUS_VISIVEIS_LOJA = new Set(["aguardando", "aceito", "pronto", "saiu", "entregue"]);
const PRODUTO_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// Valor de estoque com controle, ou null = sem controle (nulo/ausente/
// vazio no site, negativo no Admin nativo, lixo não numérico).
export function estoqueControladoValor(valor) {
  if (valor === null || valor === undefined || valor === "") return null;
  const n = Number(valor);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

// Quantidades somadas por produto a partir dos itens do pedido.
export function quantidadesItensPedido(itens) {
  const qtds = {};
  if (!Array.isArray(itens)) return qtds;
  for (const item of itens) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!PRODUTO_ID_RE.test(id)) continue;
    const qtd = Math.round(Number(item.qtd));
    if (!Number.isFinite(qtd) || qtd < 1 || qtd > 99) continue;
    qtds[id] = Math.min(200, (qtds[id] || 0) + qtd);
  }
  return qtds;
}

// O pedido está com o estoque atualmente descontado?
export function estoqueDescontado(pedido) {
  return !!(pedido && pedido.estoqueBaixado === true && pedido.estoqueDevolvido !== true);
}

// Decisão pura: este pedido deve baixar (acao="baixa") ou devolver
// (acao="devolucao") estoque agora? Retorna {deve, quantidades}.
export function decidirEstoquePedido(pedido, acao) {
  const p = pedido || {};
  if (acao === "baixa") {
    if (!STATUS_VISIVEIS_LOJA.has(p.status) || estoqueDescontado(p))
      return { deve: false, quantidades: {} };
    return { deve: true, quantidades: quantidadesItensPedido(p.itens) };
  }
  if (acao === "devolucao") {
    if (!["recusado", "cancelado"].includes(p.status) || !estoqueDescontado(p))
      return { deve: false, quantidades: {} };
    // Devolve o que foi realmente baixado; pedidos sem o mapa (não deve
    // acontecer) caem para as quantidades dos itens.
    const baixado =
      p.estoqueBaixadoItens && typeof p.estoqueBaixadoItens === "object"
        ? quantidadesItensPedido(
            Object.entries(p.estoqueBaixadoItens).map(([id, qtd]) => ({ id, qtd }))
          )
        : quantidadesItensPedido(p.itens);
    return { deve: true, quantidades: baixado };
  }
  return { deve: false, quantidades: {} };
}

const FIRESTORE_DOCS_PATH =
  `projects/${FIRESTORE_PROJECT_ID}/databases/${FIRESTORE_DATABASE_ID}/documents`;

// Monta as writes do :commit atômico (pura/testável). produtos: mapa
// id -> dados; produtosMeta: id -> {updateTime}. Só entram produtos que
// existem e têm controle de estoque; na baixa, o desconto é limitado ao
// estoque atual (nunca negativo). Retorna {writes, quantidadesAplicadas}.
export function montarWritesEstoque({
  pedidoId,
  acao,
  quantidades,
  produtos,
  produtosMeta,
  pedidoUpdateTime,
  agoraMs = Date.now(),
}) {
  const aplicadas = {};
  const writes = [];
  for (const [id, qtd] of Object.entries(quantidades || {})) {
    const produto = produtos ? produtos[id] : null;
    if (!produto) continue; // produto apagado: nada a mexer (e não recria)
    const estoque = estoqueControladoValor(produto.stock);
    if (estoque === null) continue; // sem controle
    const delta = acao === "baixa" ? -Math.min(qtd, estoque) : qtd;
    aplicadas[id] = Math.abs(delta);
    if (delta === 0) continue;
    const meta = (produtosMeta && produtosMeta[id]) || {};
    writes.push({
      transform: {
        document: `${FIRESTORE_DOCS_PATH}/cardapio_produtos/${id}`,
        fieldTransforms: [
          { fieldPath: "stock", increment: { integerValue: String(delta) } },
        ],
      },
      // Trava: produto mudou desde a leitura (outra baixa, edição no
      // Admin) -> o commit inteiro falha e quem chama relê e recalcula.
      currentDocument: meta.updateTime
        ? { updateTime: meta.updateTime }
        : { exists: true },
    });
  }
  const camposPedido =
    acao === "baixa"
      ? {
          estoqueBaixado: true,
          estoqueDevolvido: false,
          estoqueBaixadoItens: aplicadas,
          estoqueBaixadoEm: new Date(agoraMs),
        }
      : { estoqueDevolvido: true, estoqueDevolvidoEm: new Date(agoraMs) };
  writes.push({
    update: {
      name: `${FIRESTORE_DOCS_PATH}/pedidos/${pedidoId}`,
      fields: codificarCamposFirestore(camposPedido),
    },
    updateMask: { fieldPaths: Object.keys(camposPedido) },
    ...(pedidoUpdateTime
      ? { currentDocument: { updateTime: pedidoUpdateTime } }
      : { currentDocument: { exists: true } }),
  });
  return { writes, quantidadesAplicadas: aplicadas };
}

// Aplica baixa/devolução de um pedido com retry em conflito de versão.
// Nunca lança para o chamador do fluxo principal: retorna {feito, motivo}
// e a reconciliação do cron tenta de novo depois se algo falhar.
async function aplicarEstoquePedido(pedidoId, env, acao, agoraMs = Date.now(), opcoes = {}) {
  if (!parseContaServico(env)) return { feito: false, motivo: "sem_conta_servico" };
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    try {
      const registro = await lerPedidoFirestore(pedidoId, env, { exigirAuth: true });
      if (!registro) return { feito: false, motivo: "pedido_nao_encontrado" };
      const pedido = registro.dados;
      if (acao === "baixa" && !opcoes.ignorarCorte) {
        const criadoMs = criadoEmMsDoPedido(pedido);
        if (criadoMs === null || criadoMs < ESTOQUE_BAIXA_DESDE_MS)
          return { feito: false, motivo: "antes_do_corte" };
      }
      const decisao = decidirEstoquePedido(pedido, acao);
      if (!decisao.deve) return { feito: false, motivo: "nada_a_fazer" };
      const cardapio = await lerCardapioFirestore(env);
      if (!cardapio) return { feito: false, motivo: "firestore_indisponivel" };
      const { writes, quantidadesAplicadas } = montarWritesEstoque({
        pedidoId,
        acao,
        quantidades: decisao.quantidades,
        produtos: cardapio.produtos,
        produtosMeta: cardapio.produtosMeta,
        pedidoUpdateTime: registro.updateTime,
        agoraMs,
      });
      const token = await obterTokenFirestore(env, agoraMs);
      const resp = await fetchComTimeout(`${FIRESTORE_DOCUMENTS_URL}:commit`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ writes }),
      });
      if (resp.ok) {
        console.log(
          `estoque ${acao} pedido ${pedidoId}:`,
          JSON.stringify(quantidadesAplicadas)
        );
        return { feito: true, quantidades: quantidadesAplicadas };
      }
      if ([400, 409, 412].includes(resp.status) && tentativa < 2) continue;
      console.log(`estoque ${acao} pedido ${pedidoId}: commit HTTP ${resp.status}`);
      return { feito: false, motivo: "commit_" + resp.status };
    } catch (erro) {
      console.log(`estoque ${acao} pedido ${pedidoId}:`, erro && erro.codigo);
      if (tentativa === 2) return { feito: false, motivo: "erro" };
    }
  }
  return { feito: false, motivo: "conflito" };
}

// Reconciliação no cron (5 min): baixa pedidos visíveis criados depois do
// corte que ainda não baixaram e devolve os recusados/cancelados que
// baixaram. É o caminho que garante a devolução quando a recusa é escrita
// direto no Firestore pelo Admin (site/nativo).
export async function reconciliarEstoquePedidos(env, agoraMs = Date.now()) {
  if (!parseContaServico(env)) return { baixados: 0, devolvidos: 0 };
  let baixados = 0;
  let devolvidos = 0;
  try {
    const visiveis = await consultarPedidosPorStatus(
      env,
      [...STATUS_VISIVEIS_LOJA],
      { maxPaginas: 3, tamanhoPagina: 50, descendente: true }
    );
    for (const { id, dados } of visiveis) {
      const criadoMs = criadoEmMsDoPedido(dados);
      if (criadoMs === null || criadoMs < ESTOQUE_BAIXA_DESDE_MS) continue;
      if (!decidirEstoquePedido(dados, "baixa").deve) continue;
      const r = await aplicarEstoquePedido(id, env, "baixa", agoraMs);
      if (r.feito) baixados++;
    }
  } catch (erro) {
    console.log("estoque cron baixa:", erro && erro.codigo);
  }
  try {
    const encerrados = await consultarPedidosPorStatus(
      env,
      ["recusado", "cancelado"],
      { maxPaginas: 3, tamanhoPagina: 50, descendente: true }
    );
    for (const { id, dados } of encerrados) {
      if (!decidirEstoquePedido(dados, "devolucao").deve) continue;
      const r = await aplicarEstoquePedido(id, env, "devolucao", agoraMs);
      if (r.feito) devolvidos++;
    }
  } catch (erro) {
    console.log("estoque cron devolucao:", erro && erro.codigo);
  }
  return { baixados, devolvidos };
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
    pedidos = await consultarPedidosPorStatus(
      env,
      ["aguardando", "aguardando_pagamento"],
      { maxPaginas: 10 }
    );
  } catch {
    return { verificados: 0, corrigidos: 0, suspeitos: 0 };
  }
  let corrigidos = 0;
  let suspeitos = 0;
  for (const { id, dados, updateTime } of pedidos) {
    try {
      if (dados.valorValidado === true || dados.valorSuspeito === true) continue;
      const valores = recalcularValoresPedido(
        dados.itens,
        dados.tipo === "retirada" ? "retirada" : "entrega",
        cardapio.produtos,
        cardapio.config,
        { maioneseOpcional: true }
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
          agoraMs,
          { updateTime }
        );
        if (divergente) corrigidos++;
      } else {
        await atualizarPedidoFirestore(
          id,
          { valorValidado: false, valorSuspeito: true },
          env,
          agoraMs,
          { updateTime }
        );
        suspeitos++;
      }
    } catch (erro) {
      // conflito_versao: alguém mexeu no pedido no meio; próximo ciclo revê.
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
  testMode: false,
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
        ? Math.min(Math.round(deliveryFee), 10000)
        : CONFIG_PADRAO.deliveryFee,
    minOrder:
      minOrder !== null && Number.isFinite(minOrder) && minOrder >= 0
        ? Math.min(Math.round(minOrder), 100000)
        : CONFIG_PADRAO.minOrder,
    openDays: openDays && openDays.length ? [...new Set(openDays)] : [...CONFIG_PADRAO.openDays],
    openTime: horaParaMins(str(f.openTime)) !== null ? str(f.openTime) : CONFIG_PADRAO.openTime,
    closeTime: horaParaMins(str(f.closeTime)) !== null ? str(f.closeTime) : CONFIG_PADRAO.closeTime,
    paused: !!(f.paused && f.paused.booleanValue === true),
    pausedDates,
    // Abertura manual/modo teste da LOJA (só quem edita a config no Admin
    // liga): com ele, /pedido/criar aceita fora do horário para teste.
    // Flag "teste" vinda do aparelho do cliente NÃO é aceita — seria um
    // passe livre para qualquer um pedir com a loja fechada.
    testMode: [f.testMode, f.modoTeste, f.manualOpen, f.aberturaManual, f.forceOpen].some(
      (v) => v && v.booleanValue === true
    ),
  };
}

// A loja está aberta agora? (config do Admin + relógio America/Sao_Paulo)
// Retorna {aberta, motivo: "aberta"|"teste"|"pausada"|"fechada"}.
// Horário que vira a meia-noite (ex.: 18:00–00:30) é respeitado: depois da
// meia-noite vale o dia anterior. Tolerância de 2 min após o fechamento
// para o pedido enviado no último instante não cair na virada do relógio.
export function lojaAberta(config, agoraMs = Date.now()) {
  if (config && config.testMode) return { aberta: true, motivo: "teste" };
  const cfg = config || CONFIG_PADRAO;
  if (cfg.paused) return { aberta: false, motivo: "pausada" };
  const agora = partesSaoPaulo(new Date(agoraMs));
  const openMins = horaParaMins(cfg.openTime);
  const closeMins = horaParaMins(cfg.closeTime);
  if (openMins === null || closeMins === null || openMins === closeMins)
    return { aberta: false, motivo: "fechada" };
  const TOLERANCIA = 2;
  const diaAberto = (day, dataISO) =>
    cfg.openDays.includes(day) && !cfg.pausedDates.includes(dataISO);
  if (closeMins > openMins) {
    if (!diaAberto(agora.day, agora.dataISO))
      return {
        aberta: false,
        motivo: cfg.pausedDates.includes(agora.dataISO) ? "pausada" : "fechada",
      };
    const aberta = agora.mins >= openMins && agora.mins < closeMins + TOLERANCIA;
    return { aberta, motivo: aberta ? "aberta" : "fechada" };
  }
  // Vira a meia-noite: à noite vale hoje; de madrugada, ontem.
  if (agora.mins >= openMins) {
    const aberta = diaAberto(agora.day, agora.dataISO);
    return { aberta, motivo: aberta ? "aberta" : "fechada" };
  }
  const ontem = partesSaoPaulo(new Date(agoraMs - 24 * 60 * 60 * 1000));
  const aberta =
    agora.mins < closeMins + TOLERANCIA && diaAberto(ontem.day, ontem.dataISO);
  return { aberta, motivo: aberta ? "aberta" : "fechada" };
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

export function montarPayloadsHorario(tipo, config, agora) {
  const aviso = montarAvisoHorario(tipo, config, agora);
  const base = {
    app_id: ONESIGNAL_APP_ID,
    priority: 10,
    headings: { en: aviso.titulo, pt: aviso.titulo },
    contents: { en: aviso.mensagem, pt: aviso.mensagem },
    data: { evento: "horario_loja", tipo,
      destinoUrl: SITE_URL + "/?destino=inicio" },
  };
  return comFanOutToque(base,
    [{ field: "tag", key: "papel", relation: "=", value: "cliente" }]);
}

export function montarPayloadHorario(tipo, config, agora) {
  return montarPayloadsHorario(tipo, config, agora)[0];
}

// Envia um payload ao OneSignal com o segredo do ambiente.
// Retorna {ok} sem lançar; sem segredo, ok=false e nada quebra.
async function enviarPush(payload, env) {
  const restKey = env && env.ONESIGNAL_REST_KEY;
  if (!restKey) return { ok: false, erro: "push_nao_configurado" };
  const tentar = async (corpo) => {
    let upstream;
    try {
      upstream = await fetchComTimeout(ONESIGNAL_URL, {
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


// Envia a lista (fan-out toque/antigo, chat p/ 2 papeis): ok se algum
// envio foi aceito (a outra metade pode ter 0 aparelhos, ex.: todos ja
// atualizaram ou nenhum atualizou ainda).
async function enviarPayloads(payloads, env) {
  const envios = [];
  for (const payload of payloads) envios.push(await enviarPush(payload, env));
  const ok = envios.find((e) => e.ok);
  return ok || envios[0] || { ok: false, erro: "push_indisponivel" };
}

// ---------------------------------------------------------------------------
// Limpeza de pedidos antigos (prazo escolhido pelo Keven em 2026-12-25:
// 2 dias). Pedido finalizado (entregue/recusado/cancelado) há mais de
// 2 dias é apagado do banco pelo cron, junto com as mensagens do chat
// (foto/comprovante vivem no próprio documento do pedido). Pedido ativo
// e Pix pendente NUNCA são apagados. Conta de serviço ignora as regras;
// sem o segredo FIREBASE_SERVICE_ACCOUNT_JSON nada é apagado.
// ---------------------------------------------------------------------------

const PEDIDO_LIMPEZA_APOS_MS = 2 * 24 * 60 * 60 * 1000;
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

// Decide se o pedido finalizado já pode ser apagado (2 dias). Pura/testável.
// Travas: só status final; Pix ainda pendente/divergente segura; pedido
// recusado/cancelado com estoque ainda descontado espera a devolução do
// cron de estoque (apagar antes perderia a devolução).
export function decidirLimpezaPedido(pedido, agoraMs = Date.now()) {
  if (!pedido || !STATUS_FINAIS.has(pedido.status)) return false;
  if (["pendente", "divergente"].includes(pedido.pagamentoStatus))
    return false;
  if (["recusado", "cancelado"].includes(pedido.status)
      && pedido.estoqueBaixado === true
      && pedido.estoqueDevolvido !== true) return false;
  const fim = finalizadoEmMs(pedido);
  return fim > 0 && agoraMs - fim > PEDIDO_LIMPEZA_APOS_MS;
}
export const decidirLimpezaChat = decidirLimpezaPedido;

async function consultarPedidosFinalizados(env) {
  // Paginado e do mais antigo para o mais novo: finalizado antigo não fica
  // preso atrás de 50 recentes (chat além dos 7 dias prometidos).
  return consultarPedidosPorStatus(env, [...STATUS_FINAIS], { maxPaginas: 20 });
}

// Apaga as mensagens de um pedido (até 200 por ciclo; o resto vai no
// próximo). Retorna quantas foram apagadas.
async function apagarMensagensDoPedido(pedidoId, env) {
  const token = await obterTokenFirestore(env);
  const base = `${urlPedidoFirestore(pedidoId)}/mensagens`;
  let resp;
  try {
    resp = await fetchComTimeout(`${base}?pageSize=200`, {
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
      const del = await fetchComTimeout(`${base}/${encodeURIComponent(msgId)}`, {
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

// Cron (1x por hora basta): apaga pedidos finalizados há mais de 2 dias
// (documento + mensagens). Teto por ciclo; sem conta de serviço, pula.
export async function limparPedidosAntigos(env, agoraMs = Date.now()) {
  const vazio = { verificados: 0, pedidosApagados: 0, mensagensApagadas: 0 };
  if (!parseContaServico(env)) return vazio;
  let pedidos;
  try {
    pedidos = await consultarPedidosFinalizados(env);
  } catch (erro) {
    console.log("limpeza cron: consulta de pedidos falhou:", erro && erro.codigo);
    return vazio;
  }
  let pedidosApagados = 0;
  let mensagensApagadas = 0;
  for (const { id, dados } of pedidos) {
    if (pedidosApagados >= 20) break;
    if (!decidirLimpezaPedido(dados, agoraMs)) continue;
    try {
      mensagensApagadas += await apagarMensagensDoPedido(id, env);
      const token = await obterTokenFirestore(env);
      const del = await fetchComTimeout(urlPedidoFirestore(id), {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (del.ok || del.status === 404) pedidosApagados++;
    } catch (erro) {
      console.log(`limpeza cron: erro no pedido ${id}:`, erro && erro.codigo);
    }
  }
  return { verificados: pedidos.length, pedidosApagados, mensagensApagadas };
}
export const limparChatsAntigos = limparPedidosAntigos;

// Lê a config da loja. Documento ausente (404) -> padrões; erro de rede/
// servidor -> null (não envia nada neste ciclo, tenta no próximo).
async function lerConfigLoja() {
  let resp;
  try {
    resp = await fetchComTimeout(FIRESTORE_CONFIG_URL);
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

// Marcador anti-duplicação do push de horário: documento
// sistema/push_horario_<data>_<tipo> criado uma única vez (criar de novo
// dá 409). Cron duplicado/atrasado na mesma janela não repete o aviso.
// Sem conta de serviço (ou erro ao gravar), cai para memória do isolate +
// janela de 5 min, que já era a proteção anterior. Marcadores são 1-3
// documentos pequenos por dia na coleção "sistema" (fora do cardápio).
const pushHorarioEnviado = new Set();
async function reivindicarPushHorario(tipo, agora, env, agoraMs) {
  const chave = `push_horario_${agora.dataISO}_${tipo}`;
  if (pushHorarioEnviado.has(chave)) return false;
  pushHorarioEnviado.add(chave);
  if (pushHorarioEnviado.size > 100) pushHorarioEnviado.clear();
  if (!parseContaServico(env)) return true;
  try {
    const token = await obterTokenFirestore(env, agoraMs);
    const resp = await fetchComTimeout(
      `${FIRESTORE_DOCUMENTS_URL}/sistema?documentId=${encodeURIComponent(chave)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          fields: codificarCamposFirestore({
            tipo,
            data: agora.dataISO,
            criadoEmMs: agoraMs,
          }),
        }),
      }
    );
    if (resp.status === 409) return false; // outro ciclo já enviou hoje
    return true; // gravou, ou erro qualquer: memória/janela seguram
  } catch {
    return true;
  }
}

// Envio falhou depois de reivindicar: apaga o marcador para o próximo
// ciclo dentro da janela poder tentar de novo.
async function liberarPushHorario(tipo, agora, env, agoraMs) {
  const chave = `push_horario_${agora.dataISO}_${tipo}`;
  pushHorarioEnviado.delete(chave);
  if (!parseContaServico(env)) return;
  try {
    const token = await obterTokenFirestore(env, agoraMs);
    await fetchComTimeout(
      `${FIRESTORE_DOCUMENTS_URL}/sistema/${encodeURIComponent(chave)}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }
    );
  } catch {
    // Marcador órfão só custa o aviso de hoje; duplicar custaria mais.
  }
}


// ---------------------------------------------------------------------------
// Push de sacola abandonada (pedido do Keven em 2026-12-25).
//
// O aparelho (logado ou convidado — tanto faz, é o aparelho) registra a
// sacola em POST /sacola {aparelhoId, itens, totalCentavos} a cada mudança
// e grava a tag OneSignal sacola_id=<aparelhoId> (+ sacola_ts). Sem dado
// pessoal: só contagem e total. Sacola vazia/pedido feito -> itens=0 apaga
// o registro. O cron (5 min) avisa quem montou sacola há 30+ min e não
// finalizou: 1 push gentil, no máximo 1 por aparelho por dia, só com a
// loja aberta de verdade (horário do Admin, ex. 18h-22h; nunca de
// madrugada, nunca pausada/fechada, nem nos últimos 15 min antes de
// fechar). Depois do aviso o registro fica marcado (avisadoEmMs +
// ultimoAvisoData) e é limpo em 24h; sacola velha (>6h sem mexer) não
// recebe aviso. Coleção sacolas_abandonadas só é acessada pela conta de
// serviço (regras do Firestore negam o resto por padrão).
// ---------------------------------------------------------------------------

const SACOLA_ESPERA_MS = 30 * 60 * 1000;
const SACOLA_VALIDADE_MS = 6 * 60 * 60 * 1000;
const APARELHO_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validarRegistroSacola(body) {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return { ok: false, erro: "corpo_invalido" };
  const aparelhoId = typeof body.aparelhoId === "string" ? body.aparelhoId.trim() : "";
  if (!APARELHO_ID_RE.test(aparelhoId)) return { ok: false, erro: "aparelho_invalido" };
  const itens = Number(body.itens);
  if (!Number.isInteger(itens) || itens < 0 || itens > 200)
    return { ok: false, erro: "itens_invalidos" };
  const totalCentavos = Number(body.totalCentavos || 0);
  if (!Number.isFinite(totalCentavos) || totalCentavos < 0 || totalCentavos > 10000000)
    return { ok: false, erro: "total_invalido" };
  return { ok: true, dados: { aparelhoId, itens, totalCentavos: Math.round(totalCentavos) } };
}

// Decide se a sacola merece o aviso agora. Pura/testável.
export function decidirAvisoSacola(sacola, config, agoraMs = Date.now()) {
  if (!sacola || !(Number(sacola.itens) > 0)) return false;
  const atualizadoEmMs = Number(sacola.atualizadoEmMs) || 0;
  if (!atualizadoEmMs) return false;
  const idade = agoraMs - atualizadoEmMs;
  if (idade < SACOLA_ESPERA_MS || idade > SACOLA_VALIDADE_MS) return false;
  // Já avisado para ESTA sacola (sem mexer depois): não repete.
  if ((Number(sacola.avisadoEmMs) || 0) >= atualizadoEmMs) return false;
  const agora = partesSaoPaulo(new Date(agoraMs));
  // Máximo 1 por aparelho por dia, mesmo que monte outra sacola.
  if (sacola.ultimoAvisoData === agora.dataISO) return false;
  // Só loja aberta de verdade (modo teste/manual não dispara marketing)
  // e com pelo menos 15 min até fechar para dar tempo de pedir.
  const estado = lojaAberta(config, agoraMs);
  if (!estado.aberta || estado.motivo !== "aberta") return false;
  const closeMins = horaParaMins((config || CONFIG_PADRAO).closeTime);
  if (closeMins !== null && closeMins > agora.mins && closeMins - agora.mins < 15)
    return false;
  return true;
}

export function montarPayloadsSacola(aparelhoId, sacola, config) {
  const nome = (config && config.storeName) || CONFIG_PADRAO.storeName;
  const itens = Number(sacola && sacola.itens) || 0;
  const mensagem = itens > 1
    ? `Você deixou ${itens} itens na sacola da ${nome}. Quer finalizar seu pedido? 🍔`
    : `Sua sacola tá te esperando na ${nome} 🍔 Quer finalizar seu pedido?`;
  const base = {
    app_id: ONESIGNAL_APP_ID,
    priority: 10,
    headings: { en: "Sua sacola tá te esperando 🍔", pt: "Sua sacola tá te esperando 🍔" },
    contents: { en: mensagem, pt: mensagem },
    data: { evento: "sacola_abandonada", destinoUrl: SITE_URL + "/?destino=sacola" },
  };
  return comFanOutToque(base, [
    { field: "tag", key: "papel", relation: "=", value: "cliente" },
    { operator: "AND" },
    { field: "tag", key: "sacola_id", relation: "=", value: aparelhoId },
  ]);
}

function urlSacolaFirestore(aparelhoId) {
  return `${FIRESTORE_DOCUMENTS_URL}/sacolas_abandonadas/${encodeURIComponent(aparelhoId)}`;
}

async function lerSacolaFirestore(aparelhoId, env) {
  const token = await obterTokenFirestore(env);
  const resp = await fetchComTimeout(urlSacolaFirestore(aparelhoId), {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (resp.status === 404) return null;
  if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
  const parsed = parseDocumentoFirestore(await resp.json().catch(() => null));
  return parsed ? parsed.dados : null;
}

async function gravarSacolaFirestore(aparelhoId, campos, env) {
  const params = new URLSearchParams();
  for (const chave of Object.keys(campos)) params.append("updateMask.fieldPaths", chave);
  const token = await obterTokenFirestore(env);
  const resp = await fetchComTimeout(
    `${urlSacolaFirestore(aparelhoId)}?${params.toString()}`,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ fields: codificarCamposFirestore(campos) }),
    }
  );
  if (!resp.ok) throw erroComCodigo("firestore_indisponivel", 502);
}

async function apagarSacolaFirestore(aparelhoId, env) {
  const token = await obterTokenFirestore(env);
  const resp = await fetchComTimeout(urlSacolaFirestore(aparelhoId), {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok && resp.status !== 404) throw erroComCodigo("firestore_indisponivel", 502);
}

// POST /sacola: registra/atualiza a sacola do aparelho (itens=0 apaga).
async function handleSacola(request, env) {
  if (request.method !== "POST")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405, { Allow: "POST" });
  const invalido = validarPostNavegador(request);
  if (invalido) return invalido;
  const limite = limitarPorIp(request, "sacola", 60, 60 * 1000);
  if (limite) return limite;
  const { body, respostaErro } = await lerCorpoJson(request, MAX_BODY_BYTES);
  if (respostaErro) return respostaErro;
  const validacao = validarRegistroSacola(body);
  if (!validacao.ok) return jsonResponse({ ok: false, erro: validacao.erro }, 400);
  if (!parseContaServico(env))
    return jsonResponse({ ok: false, erro: "indisponivel" }, 503);
  const { aparelhoId, itens, totalCentavos } = validacao.dados;
  try {
    if (itens === 0) {
      await apagarSacolaFirestore(aparelhoId, env);
      return jsonResponse({ ok: true, registrada: false });
    }
    // Preserva o marcador do dia: montar outra sacola depois do aviso
    // não gera segundo push no mesmo dia.
    const anterior = await lerSacolaFirestore(aparelhoId, env).catch(() => null);
    await gravarSacolaFirestore(aparelhoId, {
      itens,
      totalCentavos,
      atualizadoEmMs: Date.now(),
      avisadoEmMs: (anterior && Number(anterior.avisadoEmMs)) || 0,
      ultimoAvisoData: (anterior && anterior.ultimoAvisoData) || "",
    }, env);
    return jsonResponse({ ok: true, registrada: true });
  } catch (erro) {
    console.log("sacola: registro falhou:", erro && erro.codigo);
    return jsonResponse({ ok: false, erro: "indisponivel" }, 502);
  }
}

// Cron: avisa sacolas abandonadas e limpa registros velhos.
export async function processarSacolasAbandonadas(env, config, agoraMs = Date.now()) {
  const vazio = { verificadas: 0, avisadas: 0, limpas: 0 };
  if (!parseContaServico(env) || !config) return vazio;
  let docs;
  try {
    const token = await obterTokenFirestore(env, agoraMs);
    const resp = await fetchComTimeout(
      `${FIRESTORE_DOCUMENTS_URL}/sacolas_abandonadas?pageSize=100`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (resp.status === 404) return vazio;
    if (!resp.ok) return vazio;
    const dados = await resp.json().catch(() => ({}));
    docs = Array.isArray(dados.documents) ? dados.documents : [];
  } catch {
    return vazio;
  }
  const agora = partesSaoPaulo(new Date(agoraMs));
  let avisadas = 0, limpas = 0;
  for (const doc of docs) {
    const parsed = parseDocumentoFirestore(doc);
    if (!parsed || !parsed.id) continue;
    const sacola = parsed.dados;
    const idade = agoraMs - (Number(sacola.atualizadoEmMs) || 0);
    // Limpeza: vazia, velha demais ou já avisada há mais de 1 dia.
    if (!(Number(sacola.itens) > 0) || idade > 24 * 60 * 60 * 1000) {
      try { await apagarSacolaFirestore(parsed.id, env); limpas++; } catch {}
      continue;
    }
    if (avisadas >= 20) continue;
    if (!decidirAvisoSacola(sacola, config, agoraMs)) continue;
    const r = await enviarPayloads(
      montarPayloadsSacola(parsed.id, sacola, config), env);
    if (r.ok) {
      avisadas++;
      try {
        await gravarSacolaFirestore(parsed.id, {
          avisadoEmMs: agoraMs, ultimoAvisoData: agora.dataISO,
        }, env);
      } catch {}
    }
  }
  return { verificadas: docs.length, avisadas, limpas };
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
        if (!(await reivindicarPushHorario(tipo, agora, env, agoraMs))) {
          console.log(`push horario ${tipo}: ja enviado hoje, pulando`);
          continue;
        }
        const r = await enviarPayloads(montarPayloadsHorario(tipo, config, agora), env);
        if (!r.ok) await liberarPushHorario(tipo, agora, env, agoraMs);
        console.log(`push horario ${tipo}:`, JSON.stringify(r));
      }
    }
  } catch (erro) {
    console.log("push horario: erro inesperado:", erro && erro.message);
  }
  try {
    const configSacola = await lerConfigLoja();
    const sacolas = await processarSacolasAbandonadas(env, configSacola, agoraMs);
    if (sacolas.avisadas || sacolas.limpas)
      console.log(`sacola cron: ${sacolas.avisadas} aviso(s), ${sacolas.limpas} limpeza(s)`);
  } catch (erro) {
    console.log("sacola cron: erro inesperado:", erro && erro.message);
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
    const estoque = await reconciliarEstoquePedidos(env, agoraMs);
    if (estoque.baixados || estoque.devolvidos)
      console.log(
        `estoque cron: ${estoque.baixados} baixa(s), ${estoque.devolvidos} devolucao(oes)`
      );
  } catch (erro) {
    console.log("estoque cron: erro inesperado:", erro && erro.message);
  }
  try {
    const resultado = await expirarPedidosPixVencidos(env, agoraMs);
    if (resultado.expirados)
      console.log(`pix cron: ${resultado.expirados} pedido(s) expirado(s)`);
  } catch (erro) {
    console.log("pix cron: erro inesperado:", erro && erro.message);
  }
  // Limpeza de pedidos finalizados há mais de 2 dias: 1x por hora.
  try {
    if (agoraMs % (60 * 60 * 1000) < 5 * 60 * 1000) {
      const limpeza = await limparPedidosAntigos(env, agoraMs);
      if (limpeza.pedidosApagados)
        console.log(
          `limpeza cron: ${limpeza.pedidosApagados} pedido(s) apagado(s), ${limpeza.mensagensApagadas} mensagem(ns)`
        );
    }
  } catch (erro) {
    console.log("limpeza cron: erro inesperado:", erro && erro.message);
  }
}

// Dedupe de avisos neste isolate: mesmo evento+pedido(+status/autor) não
// repete em 10 min (chat: 10s, conversa rápida). Só marca em sucesso ou
// durante o envio; falha libera para tentar de novo.
const avisosRecentes = new Map();

async function handleNotify(request, env) {
  if (request.method !== "POST")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405, { Allow: "POST" });
  const invalido = validarPostNavegador(request);
  if (invalido) return invalido;
  const limite = limitarPorIp(request, "notify", 60, 60 * 1000);
  if (limite) return limite;

  const { body, respostaErro } = await lerCorpoJson(request, MAX_BODY_BYTES);
  if (respostaErro) return respostaErro;
  const validacao = validarEvento(body);
  if (!validacao.ok) return jsonResponse({ ok: false, erro: validacao.erro }, 400);
  const dados = validacao.dados;

  // O aviso só sai se o pedido EXISTE e o status no banco combina com o
  // evento — URL do /notify na mão de estranho não vira push urgente falso
  // para a equipe. (Quem escreveu no chat não dá para provar sem login;
  // ali valem existência do pedido + limite por IP + dedupe de 10s.)
  // Corrida de leitura: o Admin grava o status e avisa em seguida; se o
  // Worker ler o Firestore antes de o novo status assentar, relê após
  // breve espera (2x) antes de recusar — senão o push se perdia (409).
  let pedido = null;
  let statusConfere = false;
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    if (tentativa > 0)
      await new Promise((r) => setTimeout(r, tentativa * 900));
    let registro;
    try {
      registro = await lerPedidoFirestore(dados.pedidoId, env);
    } catch {
      return jsonResponse({ ok: false, erro: "firestore_indisponivel" }, 502);
    }
    if (!registro)
      return jsonResponse({ ok: false, erro: "pedido_nao_encontrado" }, 404);
    pedido = registro.dados;
    const criadoEmMs = criadoEmMsDoPedido(pedido);
    statusConfere =
      dados.evento === "pedido_novo"
        ? pedido.status === "aguardando" &&
          criadoEmMs !== null &&
          Date.now() - criadoEmMs < 2 * 60 * 60 * 1000
        : dados.evento === "pedido_pronto"
          ? pedido.status === "pronto"
          : dados.evento === "status_cliente"
            ? pedido.status === dados.status
            : pedido.status !== "aguardando_pagamento"; // chat_mensagem
    if (statusConfere) break;
    // chat_mensagem não depende de status novo assentando: não espera.
    if (dados.evento === "chat_mensagem") break;
  }
  if (!statusConfere)
    return jsonResponse({ ok: false, erro: "status_nao_confere" }, 409);

  // Número/tipo oficiais do banco, não os que vieram no corpo.
  const dadosEfetivos = {
    ...dados,
    numero: numeroValido(pedido.numero) || dados.numero,
    tipo: TIPOS.has(pedido.tipo) ? pedido.tipo : dados.tipo,
  };

  const chaveDedupe =
    dados.evento + "|" + dados.pedidoId + "|" + (dados.status || dados.autor || "");
  const ttlDedupe = dados.evento === "chat_mensagem" ? 10000 : 10 * 60 * 1000;
  const agora = Date.now();
  if (agora - (avisosRecentes.get(chaveDedupe) || 0) < ttlDedupe)
    return jsonResponse({ ok: true, evento: dados.evento, duplicado: true }, 200);
  avisosRecentes.set(chaveDedupe, agora);
  if (avisosRecentes.size > 1000) avisosRecentes.clear();

  const envios = [];
  for (const payload of montarPayloads(dadosEfetivos))
    envios.push(await enviarPush(payload, env));
  // OneSignal aceitou mas nenhum aparelho casou (recipients 0 em todos):
  // é falha repetível (tag ainda sincronizando / inscrição morta), não
  // sucesso — libera o dedupe para o retry do Admin/entregador/cliente.
  const destinatarios = envios.reduce(
    (soma, e) => soma + (e.ok && typeof e.recipients === "number" ? e.recipients : 0), 0);
  const algumSemContagem = envios.some((e) => e.ok && typeof e.recipients !== "number");
  console.log("notify:", dados.evento, "destinatarios:", destinatarios,
    "envios:", JSON.stringify(envios.map((e) => ({
      ok: !!e.ok, recipients: e.recipients ?? null, erro: e.erro || null }))));
  if (!envios.some((e) => e.ok) || (destinatarios === 0 && !algumSemContagem)) {
    avisosRecentes.delete(chaveDedupe);
    const primeiro = envios[0] || {};
    // Sem contagem de aparelhos nem detalhe do OneSignal na resposta
    // (oráculo); o detalhe fica só no log do Worker.
    console.log("notify: push falhou:", JSON.stringify(primeiro));
    return jsonResponse(
      {
        ok: false,
        erro:
          primeiro.erro === "push_nao_configurado"
            ? "push_nao_configurado"
            : "push_indisponivel",
      },
      primeiro.erro === "push_nao_configurado" ? 503 : 502
    );
  }
  return jsonResponse({ ok: true, evento: dados.evento }, 200);
}

// --- Login Google do cliente (OAuth no servidor, p/ o app nativo) ----------
// Fluxo: o app gera um state aleatório, abre /auth/google/iniciar?state=...
// no navegador, o Google volta em /auth/google/callback, o Worker troca o
// código pelo id_token e guarda em auth_sessoes/{sha256(state)} por 5 min;
// o app busca em /auth/google/resultado?state=... (leitura única: apaga ao
// entregar) e entra no Firebase Auth com esse id_token. O state nunca vira
// ID de documento em claro e o token nunca aparece em página/log.

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const AUTH_SESSAO_TTL_MS = 5 * 60 * 1000;
const STATE_AUTH_RE = /^[A-Za-z0-9_-]{32,64}$/;

// State do OAuth: 32–64 chars URL-safe (o app gera com aleatoriedade forte).
export function validarStateAuth(state) {
  return typeof state === "string" && STATE_AUTH_RE.test(state);
}

// URL de autorização do Google (pura/testável).
export function montarUrlGoogleAuth({ clientId, origin, state }) {
  const url = new URL(GOOGLE_AUTH_URL);
  url.searchParams.set("client_id", String(clientId || ""));
  url.searchParams.set("redirect_uri", `${origin}/auth/google/callback`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("state", String(state || ""));
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

function googleClientId(env) {
  const id = env && env.GOOGLE_CLIENT_ID;
  return typeof id === "string" && id.trim() ? id.trim() : "";
}
function googleClientSecret(env) {
  const segredo = env && env.GOOGLE_CLIENT_SECRET;
  return typeof segredo === "string" && segredo.trim() ? segredo.trim() : "";
}
// Login só liga com ID + segredo (iniciar sem segredo seria beco sem saída
// no callback) e com a conta de serviço p/ guardar a sessão no Firestore.
function loginGoogleConfigurado(env) {
  return Boolean(
    googleClientId(env) && googleClientSecret(env) && parseContaServico(env)
  );
}

async function sha256Hex(texto) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(texto)
  );
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Página simples do callback (sucesso/erro). Texto fixo nosso, sem dado do
// cliente e NUNCA com o token.
function paginaAuthGoogle(titulo, mensagem, status) {
  const html =
    "<!DOCTYPE html><html lang=\"pt-BR\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
    `<title>${titulo} · Casa do Lanche</title>` +
    "<style>body{font-family:system-ui,sans-serif;background:#fff6e5;color:#171310;" +
    "display:grid;place-items:center;min-height:100dvh;margin:0;padding:24px;" +
    "box-sizing:border-box;text-align:center}main{max-width:420px}" +
    "h1{font-size:1.6rem;margin:0 0 10px}p{color:#5c4a00;line-height:1.5;margin:0}" +
    "</style></head><body><main>" +
    `<h1>${titulo}</h1><p>${mensagem}</p>` +
    "</main></body></html>";
  return comHeadersSeguranca(
    new Response(html, {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    })
  );
}

function urlSessaoAuth(hash) {
  return `${FIRESTORE_DOCUMENTS_URL}/auth_sessoes/${encodeURIComponent(hash)}`;
}

async function gravarSessaoAuth(hash, idToken, env, agoraMs = Date.now()) {
  const token = await obterTokenFirestore(env, agoraMs);
  const resp = await fetchComTimeout(urlSessaoAuth(hash), {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      fields: codificarCamposFirestore({
        idToken,
        expiraEmMs: agoraMs + AUTH_SESSAO_TTL_MS,
        criadoEmMs: agoraMs,
      }),
    }),
  });
  if (!resp.ok) throw erroComCodigo("auth_sessao_indisponivel", 502);
}

// null se não existir; lança se o Firestore falhar (≠ "aguardando").
async function lerSessaoAuth(hash, env) {
  const token = await obterTokenFirestore(env);
  const resp = await fetchComTimeout(urlSessaoAuth(hash), {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (resp.status === 404) return null;
  if (!resp.ok) throw erroComCodigo("auth_sessao_indisponivel", 502);
  const doc = parseDocumentoFirestore(await resp.json().catch(() => null));
  return doc ? doc.dados : null;
}

async function apagarSessaoAuth(hash, env) {
  const token = await obterTokenFirestore(env);
  const resp = await fetchComTimeout(urlSessaoAuth(hash), {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!resp.ok && resp.status !== 404)
    throw erroComCodigo("auth_sessao_indisponivel", 502);
}

function handleAuthGoogleIniciar(request, env) {
  if (request.method !== "GET")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405);
  const limite = limitarPorIp(request, "auth_google_iniciar", 30, 60 * 1000);
  if (limite) return limite;
  const url = new URL(request.url);
  const state = url.searchParams.get("state") || "";
  if (!validarStateAuth(state))
    return jsonResponse({ ok: false, erro: "state_invalido" }, 400);
  if (!loginGoogleConfigurado(env))
    return jsonResponse({ ok: false, erro: "login_google_nao_configurado" }, 503);
  return comHeadersSeguranca(
    new Response(null, {
      status: 302,
      headers: {
        Location: montarUrlGoogleAuth({
          clientId: googleClientId(env),
          origin: url.origin,
          state,
        }),
        "Cache-Control": "no-store",
      },
    })
  );
}

async function handleAuthGoogleCallback(request, env) {
  if (request.method !== "GET")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405);
  const limite = limitarPorIp(request, "auth_google_callback", 30, 60 * 1000);
  if (limite) return limite;
  const url = new URL(request.url);
  const state = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code") || "";
  const erroGoogle = url.searchParams.get("error") || "";
  if (erroGoogle || !validarStateAuth(state) || !code)
    return paginaAuthGoogle(
      "Login não concluído",
      "O login com o Google foi cancelado ou não deu certo. Volte ao aplicativo Casa do Lanche e tente de novo.",
      400
    );
  if (!loginGoogleConfigurado(env))
    return paginaAuthGoogle(
      "Login indisponível",
      "O login com o Google ainda não está ligado. Volte ao aplicativo Casa do Lanche e peça sem login, normalmente.",
      503
    );
  let idToken = "";
  try {
    const resp = await fetchComTimeout(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: googleClientId(env),
        client_secret: googleClientSecret(env),
        redirect_uri: `${url.origin}/auth/google/callback`,
        grant_type: "authorization_code",
      }).toString(),
    });
    const dados = resp.ok ? await resp.json().catch(() => null) : null;
    idToken =
      dados && typeof dados.id_token === "string" ? dados.id_token.trim() : "";
    // id_token é um JWT (3 partes); qualquer outra coisa não é sessão.
    if (!idToken || idToken.split(".").length !== 3 || idToken.length > 8192)
      throw erroComCodigo("auth_google_falhou", 502);
    await gravarSessaoAuth(await sha256Hex(state), idToken, env);
  } catch (erro) {
    // Sem detalhe do Google/Firestore na página nem no log (nada de token).
    console.log(
      "auth google: callback falhou:",
      (erro && erro.codigo) || "erro_desconhecido"
    );
    return paginaAuthGoogle(
      "Login não concluído",
      "Não consegui concluir o login agora. Volte ao aplicativo Casa do Lanche e tente de novo.",
      502
    );
  }
  return paginaAuthGoogle(
    "Login concluído ✓",
    "Volte ao aplicativo Casa do Lanche para continuar. Pode fechar esta página.",
    200
  );
}

async function handleAuthGoogleResultado(request, env) {
  if (request.method !== "GET")
    return jsonResponse({ ok: false, erro: "metodo_nao_permitido" }, 405);
  // O app consulta de tempos em tempos enquanto espera o navegador voltar:
  // limite folgado, mas fechado o bastante contra chute de state.
  const limite = limitarPorIp(request, "auth_google_resultado", 120, 60 * 1000);
  if (limite) return limite;
  const url = new URL(request.url);
  const state = url.searchParams.get("state") || "";
  if (!validarStateAuth(state))
    return jsonResponse({ ok: false, erro: "state_invalido" }, 400);
  if (!loginGoogleConfigurado(env))
    return jsonResponse({ ok: false, erro: "login_google_nao_configurado" }, 503);
  try {
    const hash = await sha256Hex(state);
    const sessao = await lerSessaoAuth(hash, env);
    const idToken =
      sessao && typeof sessao.idToken === "string" ? sessao.idToken : "";
    const expiraEmMs = sessao ? Number(sessao.expiraEmMs) : NaN;
    if (!idToken || !Number.isFinite(expiraEmMs) || expiraEmMs <= Date.now()) {
      // Vencida/inválida: limpa p/ não ficar token parado no banco.
      if (sessao) await apagarSessaoAuth(hash, env).catch(() => {});
      return jsonResponse({ ok: false, erro: "aguardando" }, 404);
    }
    // Leitura única: apaga ANTES de entregar; se não apagar, não entrega
    // (o app tenta de novo) — token não pode ser buscado duas vezes.
    await apagarSessaoAuth(hash, env);
    return jsonResponse({ ok: true, idToken }, 200);
  } catch (erro) {
    console.log(
      "auth google: resultado falhou:",
      (erro && erro.codigo) || "erro_desconhecido"
    );
    return jsonResponse({ ok: false, erro: "indisponivel" }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Código-fonte/config/README do repositório nunca são servidos.
    if (caminhoBloqueado(url.pathname))
      return jsonResponse({ ok: false, erro: "rota_nao_encontrada" }, 404);
    if (url.pathname === "/notify") return handleNotify(request, env);
    if (url.pathname === "/sacola") return handleSacola(request, env);
    if (url.pathname === "/pix/criar") return handlePixCriar(request, env);
    if (url.pathname === "/pix/webhook") return handlePixWebhook(request, env);
    if (url.pathname === "/pix/status") return handlePixStatus(request, env);
    if (url.pathname === "/pix/config") return handlePixConfig(request, env);
    if (url.pathname === "/pedido/criar") return handlePedidoCriar(request, env);
    if (url.pathname === "/auth/google/iniciar")
      return handleAuthGoogleIniciar(request, env);
    if (url.pathname === "/auth/google/callback")
      return handleAuthGoogleCallback(request, env);
    if (url.pathname === "/auth/google/resultado")
      return handleAuthGoogleResultado(request, env);
    if (url.pathname.startsWith("/pedido/"))
      return jsonResponse({ ok: false, erro: "rota_nao_encontrada" }, 404);
    if (url.pathname.startsWith("/pix/"))
      return jsonResponse({ ok: false, erro: "rota_nao_encontrada" }, 404);
    if (url.pathname.startsWith("/auth/"))
      return jsonResponse({ ok: false, erro: "rota_nao_encontrada" }, 404);
    // Todo o resto (páginas, manifest, sw.js, versoes.json, ícone) é asset
    // estático — o wrangler.toml manda essas rotas passarem aqui primeiro
    // só para ganharem os headers de segurança. APKs seguem servidos
    // direto pelos assets (download sem passar pelo Worker).
    if (env && env.ASSETS) return comHeadersSeguranca(await env.ASSETS.fetch(request));
    return comHeadersSeguranca(new Response("Not found", { status: 404 }));
  },
  // Cron Trigger (wrangler.toml): push automático de abertura/quase
  // fechando/fechamento para os clientes, conforme a config da loja, e
  // expiração dos pedidos Pix aguardando_pagamento vencidos (15 min).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(event, env));
  },
};
