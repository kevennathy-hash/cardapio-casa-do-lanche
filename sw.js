// Service worker do cardápio Casa do Lanche.
// HTML: network-first (sempre busca a versão nova; cache só como reserva offline).
// Ícones/manifest: cache-first.
// NUNCA cachear: /pix/* (QR/status/config), /notify, /pedido/*,
// /auth/* (login Google: resultado carrega id_token de uso único) e
// /versoes.json — resposta velha de Pix/pedido no aparelho é risco e
// congela estado (ex.: Pix "em breve" ou QR expirado).
const CACHE = "casa-do-lanche-v32";
const CORE = ["/", "/index.html", "/admin.html", "/entregador.html", "/manifest.webmanifest", "/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(CORE)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return; // POST (/notify, /pix/criar...): rede direto
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // Firebase/fontes: direto da rede
  // Rotas dinâmicas/sensíveis: sempre rede, nunca cache (nem leitura).
  if (url.pathname === "/versoes.json" ||
      url.pathname === "/notify" ||
      url.pathname === "/pix" || url.pathname.startsWith("/pix/") ||
      url.pathname === "/pedido" || url.pathname.startsWith("/pedido/") ||
      url.pathname === "/auth" || url.pathname.startsWith("/auth/") ||
      url.pathname.endsWith(".apk")) return;

  const isHtml = req.mode === "navigate" ||
    url.pathname === "/" || url.pathname.endsWith(".html");
  if (isHtml) {
    // Network-first: cardápio atualizado sempre que houver internet.
    // Network-first com teto de 2,5s: rede lenta não segura a abertura do app;
    // se estourar, usa a cópia em cache e a rede atualiza para a próxima abertura.
    const network = fetch(req).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((cache) => cache.put(req, copy));
      }
      return res;
    });
    event.respondWith(
      Promise.race([
        network,
        new Promise((resolve) => setTimeout(() =>
          caches.match(req).then((hit) => { if (hit) resolve(hit); }), 2500))
      ]).catch(() => caches.match(req).then((hit) => hit || caches.match("/index.html")))
    );
    return;
  }
  // Demais arquivos do próprio site (ícones, manifest): cache-first,
  // guardando só resposta boa (erro não vira "arquivo" permanente).
  event.respondWith(
    caches.match(req).then((hit) =>
      hit || fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(req, copy));
        }
        return res;
      })
    )
  );
});
