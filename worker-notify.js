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
  const restKey = env && env.ONESIGNAL_REST_KEY;
  if (!restKey) return jsonResponse({ ok: false, erro: "push_nao_configurado" }, 503);

  let upstream;
  try {
    upstream = await fetch(ONESIGNAL_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Key ${restKey}`,
      },
      body: JSON.stringify(montarPayload(validacao.dados)),
    });
  } catch {
    return jsonResponse({ ok: false, erro: "onesignal_indisponivel" }, 502);
  }

  if (!upstream.ok)
    return jsonResponse({ ok: false, erro: "onesignal_recusou", status: upstream.status }, 502);

  let result = {};
  try {
    result = await upstream.json();
  } catch {
    result = {};
  }
  return jsonResponse(
    { ok: true, evento: validacao.dados.evento, recipients: result.recipients ?? null },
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
};
