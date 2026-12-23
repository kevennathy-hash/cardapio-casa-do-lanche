# Cardápio Digital — Casa do Lanche (Pirapemas-MA)

Cardápio digital com sacola e pedido pelo WhatsApp, hospedado na Cloudflare Pages
a partir deste repositório (sem comando de build, diretório de saída `/`).

- `index.html` — cardápio do cliente. Lê os produtos do Firestore em tempo real
  (coleção `cardapio_produtos`); se o Firestore falhar ou estiver vazio, usa os
  produtos embutidos no próprio arquivo (fallback).
- `admin.html` — página separada de edição: foto, preço, unidades em estoque,
  ativo/esgotado e sabores/tipos (refrigerantes, sucos etc.). O que salvar aqui
  vale na hora para todos os clientes. Também tem o painel **Pedidos** em tempo
  real (aceitar/recusar, pedido pronto, entregue/retirado).
- `entregador.html` — painel do entregador (login próprio): pedidos prontos para
  entrega, aceitar um por um, marcar entregue e abrir a rota no Google Maps
  (A = Casa do Lanche, B/C/D… = endereços na ordem aceita).

Funcionamento: quinta a domingo, 18h às 22h (America/Sao_Paulo), com bloqueio
de pedidos fora do horário (dias/horário/pausas editáveis no Admin).
Entrega R$ 3,00 com pedido mínimo padrão de R$ 15,00 (editável no Admin;
retirada sem taxa e sem mínimo). Cliente tem busca, favoritos (localStorage),
seção "Mais vendidos" (marcada no Admin) e pode instalar como app (PWA:
`manifest.webmanifest` + `sw.js` network-first + ícones da logo).
Admin avisa estoque baixo (≤5) e esgotados.
Pedidos entram pelo próprio cardápio (coleção `pedidos` no Firestore) e o
cliente acompanha o status na página; WhatsApp (98) 98449-2232 continua como
alternativa/contato. Pagamento em dinheiro (com troco opcional) ou Pix via
Mercado Pago (ver seção "Pagamento Pix" abaixo).
Imagens meramente ilustrativas.

## Sistema de pedidos (cliente + Admin + entregador)

Fluxo de status: pedido em dinheiro nasce `aguardando`; pedido Pix nasce
`aguardando_pagamento` e **só vira `aguardando` (aparecendo no Admin) depois
que o Mercado Pago confirma o pagamento** — sem pagar em 15 minutos, vira
`cancelado` e o Admin nunca vê. Depois: `aguardando` (cliente enviou) → `aceito` (Admin aceitou,
preparando) → `pronto` (Admin clicou "Pedido pronto"; entrega fica disponível
para o entregador, retirada aguarda o cliente) → `saiu` (entregador aceitou o
pedido, um por um) → `entregue`. Admin pode recusar (`recusado`) com motivo
opcional, que o cliente vê. Tudo em tempo real (`onSnapshot`) nos três
painéis/APKs. Notificações push via OneSignal: ver a seção abaixo.

**Foto de perfil do cliente (opcional):** em Meus dados o cliente escolhe uma
foto; o app comprime no aparelho (recorte quadrado 128×128, JPEG, teto de
~40KB em base64) e guarda só no `localStorage`. Ao finalizar, a foto vai no
campo `fotoCliente` do documento do pedido — Admin e entregador mostram a foto
redonda no cartão do pedido e no chat; sem foto, aparece a inicial do nome.
A regra de `create` em `pedidos` só valida os campos obrigatórios, então o
campo extra é aceito sem mudar regra. Custo: ~10–30KB por pedido, longe do
limite de 1MB do documento.

**Valores conferidos no servidor:** o total da sacola é só exibição — quem
cria o pedido é o Worker (`POST /pedido/criar`). O cliente manda itens (id,
quantidade, sabor) e o total que viu (`totalEsperado`); o Worker lê preços,
estoque e config da loja (taxa de entrega, pedido mínimo) no Firestore,
recalcula subtotal/taxa/total e grava o documento já com
`valorValidado: true`. Preço adulterado no aparelho não entra: se o total
esperado divergir do oficial (ex.: preço mudou no Admin com a sacola aberta),
o Worker responde `409 valores_atualizados` **sem criar o pedido** e o app
mostra o novo total para a pessoa confirmar de novo. Item esgotado/
inexistente, sabor inválido e entrega abaixo do mínimo são recusados
(`422`). Retry do mesmo toque não duplica (`chaveCliente` idempotente).
Se o Worker estiver fora do ar, o cliente cai para a criação direta antiga
marcada `valorValidado: false` (não perde a venda) e o cron do Worker (5 em
5 min) confere esses pedidos recentes e corrige os valores no documento;
pedido que não dá para conferir ganha `valorSuspeito: true` e o Admin/
entregador mostram o aviso "⚠️ Valores não conferidos". Pix continua
conferindo o valor pago contra o total do pedido. Para fechar a brecha de
vez (impedir escrita direta com total falso), publique a regra nova de
`create` abaixo — **só depois** de testar um pedido real pela versão nova.

## Primeiro acesso ao Admin (uma única vez — já feito; referência)

1. Abra o **Firebase Console** → projeto `gen-lang-client-0007053652`.
2. **Authentication → Sign-in method**: ative **E-mail/senha**.
3. **Authentication → Users → Add user**: crie o e-mail e a senha do Admin.
4. **Authentication → Settings → Authorized domains**: adicione o domínio onde o
   cardápio está publicado (ex.: `cardapio-casa-do-lanche.pages.dev`).
5. **Firestore Database** → banco
   `ai-studio-44c20e01-5845-4ebe-9b23-879498db07e2` → aba **Rules**: cole as
   regras abaixo e clique em **Publish**.
6. Abra `admin.html` no mesmo domínio do cardápio, entre com o e-mail/senha
   criados e clique em **“Publicar cardápio inicial”** para semear os produtos.

## Regras de segurança do Firestore

Leitura pública só do cardápio; escrita do cardápio só do Admin; pedidos conforme o bloco `pedidos`:

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /cardapio_produtos/{produto} {
      allow read: if true;
      allow write: if request.auth != null
        && request.auth.token.email == 'topjogosc@gmail.com';
    }
    match /pedidos/{pedido} {
      // Cliente acompanha o próprio pedido pelo ID (get), sem listar os outros.
      allow get: if true;
      // Só Admin e entregador listam todos os pedidos.
      allow list: if request.auth != null
        && request.auth.token.email in ['topjogosc@gmail.com', 'ENTREGADOR_EMAIL_AQUI'];
      // Pedido nasce SÓ pelo Worker (POST /pedido/criar, conta de serviço,
      // que ignora as regras) com valores recalculados no servidor.
      // Create direto do cliente é negado: sem isso, um aparelho adulterado
      // gravaria pedido com total falso por fora do Worker. Se o Worker cair,
      // o cliente cai para o pedido pelo WhatsApp (não perde a venda).
      // ⚠️ Publique esta linha só depois de testar um pedido real (dinheiro
      // e Pix) pela versão com /pedido/criar no ar.
      allow create: if false;
      // Só Admin e entregador mudam o status.
      allow update: if request.auth != null
        && request.auth.token.email in ['topjogosc@gmail.com', 'ENTREGADOR_EMAIL_AQUI'];
      allow delete: if request.auth != null
        && request.auth.token.email == 'topjogosc@gmail.com';

      // Chat temporário do pedido: mensagens em pedidos/{pedido}/mensagens.
      // Cliente não tem login: quem conhece o ID do pedido (20 caracteres
      // aleatórios, só no aparelho de quem pediu) lê e escreve como
      // "cliente". Admin/entregador precisam estar logados com os e-mails
      // da equipe. Escrita só com o pedido em andamento; depois de
      // finalizado o chat vira somente leitura (a interface esconde após
      // 24h e o cron do Worker apaga as mensagens após 7 dias).
      match /mensagens/{mensagem} {
        function equipe() {
          return request.auth != null
            && request.auth.token.email in ['topjogosc@gmail.com', 'ENTREGADOR_EMAIL_AQUI'];
        }
        function pedidoExiste() {
          return exists(/databases/$(database)/documents/pedidos/$(pedido));
        }
        function pedidoEmAndamento() {
          return get(/databases/$(database)/documents/pedidos/$(pedido)).data.status
            in ['aguardando', 'aceito', 'pronto', 'saiu'];
        }
        allow read: if pedidoExiste();
        allow create: if pedidoEmAndamento()
          && request.resource.data.keys().hasOnly(
               ['texto', 'autor', 'nome', 'criadoEm', 'criadoEmMs'])
          && request.resource.data.keys().hasAll(
               ['texto', 'autor', 'nome', 'criadoEm', 'criadoEmMs'])
          && request.resource.data.texto is string
          && request.resource.data.texto.size() > 0
          && request.resource.data.texto.size() <= 500
          && request.resource.data.nome is string
          && request.resource.data.nome.size() <= 80
          && request.resource.data.autor in ['cliente', 'admin', 'entregador']
          && (request.resource.data.autor == 'cliente' || equipe())
          && request.resource.data.criadoEm == request.time
          && request.resource.data.criadoEmMs is int
          && request.resource.data.criadoEmMs <= request.time.toMillis()
          && request.resource.data.criadoEmMs > request.time.toMillis() - 600000;
        // Ninguém edita nem apaga pela interface; a limpeza após 7 dias é
        // feita pelo Worker com a conta de serviço (ignora as regras).
        allow update, delete: if false;
      }
    }
    match /{document=**} {
      allow read, write: if false;
    }
  }
}
```

> ⚠️ **Troque `ENTREGADOR_EMAIL_AQUI`** (nas três linhas) pelo e-mail do login
> do entregador criado no Firebase Authentication. Sem publicar esse bloco,
> os pedidos não gravam e o cliente cai para o WhatsApp.
>
> ⚠️ Se esse banco já tiver outras coleções em uso (app de delivery), **não
> apague as regras existentes**: adicione apenas os blocos
> `match /cardapio_produtos/{produto} { ... }` e `match /pedidos/{pedido} { ... }`
> dentro das regras atuais (antes do `match /{document=**}` de negação, se houver).

## Como funciona a edição

- **Foto**: enviada pelo Admin, comprimida no navegador e salva no Firestore
  (sem Firebase Storage/Blaze). Produto sem foto usa a foto padrão embutida.
- **Unidades**: estoque por produto. Vazio = sem controle (o Admin nativo
  grava `-1` quando o campo fica vazio; os dois significam sem controle).
  Com 0 (ou produto inativo) aparece **Esgotado** e não entra na sacola; a
  sacola nunca passa do estoque.
- **Baixa automática de estoque** (2026-12-23): quando o pedido fica visível
  para a loja, o Worker desconta as unidades dos produtos com controle —
  **dinheiro** logo após a criação em `/pedido/criar`, **Pix só quando o
  pagamento confirma** e o pedido é liberado (Pix não pago/expirado nunca
  baixa). Se o pedido for **recusado ou cancelado depois da baixa**, as
  unidades voltam ao estoque. Como a recusa é escrita direta do Admin
  (site/nativo) no Firestore, a devolução — e qualquer baixa que tenha
  escapado da imediata — é garantida pela **reconciliação no cron** do
  Worker (a cada 5 min). Tudo idempotente: flags `estoqueBaixado` /
  `estoqueDevolvido` no pedido + gravação atômica via `:commit` do
  Firestore (flag com trava de versão e incrementos nos produtos na mesma
  transação); retry/webhook duplicado não baixa duas vezes, e o estoque
  nunca fica negativo (a baixa é limitada ao estoque atual e a quantidade
  realmente baixada fica em `estoqueBaixadoItens`, que é o que a devolução
  repõe). Pedidos criados antes de 2026-12-23 12:55 (-03) não baixam
  retroativamente na reconciliação. **Atenção: pedido de teste agora baixa
  estoque de verdade** — recusar/cancelar o pedido de teste devolve.
- **Comanda** (2026-12-23): botão **🧾 Comanda** em cada pedido do Admin
  (site e APK nativo Admin 2.5) gera a comanda em texto formatado (loja,
  número, data/hora, cliente, entrega/retirada + endereço, itens com
  sabor/observação, subtotal, taxa, total, pagamento/troco ou Pago no Pix,
  observação) com **Compartilhar** (WhatsApp etc.) e **Imprimir** (bobina
  80mm/A4, preto e branco). Telefone só aparece se o pedido tiver o campo
  (o checkout atual não coleta telefone).
- **Sabores**: um por linha no Admin. O cliente é obrigado a escolher o sabor
  ao adicionar, e o sabor vai para a sacola e para a mensagem do WhatsApp.
- **Preço** em reais no Admin (guardado em centavos no Firestore).

## Informações do estabelecimento (Admin)

Na seção **Informações do estabelecimento** do `admin.html` dá para editar nome
da loja, taxa de entrega, dias de funcionamento, horário de abertura/fechamento,
pausar a loja imediatamente e pausar em datas específicas (ex.: feriado).
Tudo vale em tempo real para os clientes e fica salvo como documento especial
`config-loja` na mesma coleção `cardapio_produtos` — sem precisar de nova
regra no Firestore. Em dia pausado, o cardápio mostra o aviso e bloqueia pedidos.

## Push OneSignal (Worker + APKs)

O site é servido por um Worker (`worker-notify.js`, ver `wrangler.toml`):
as páginas, o `manifest.webmanifest`, o `sw.js` e os 3 APKs da raiz
continuam como assets estáticos, e o Worker só trata `POST /notify`
(qualquer outra rota que chegue nele é repassada aos assets).

### Como cada aparelho se identifica

Nos APKs, a ponte `AndroidPush` identifica o aparelho no OneSignal com
tags (e, nos painéis, external id = e-mail do login):

- **Cliente**: tag `papel=cliente` (ponte do APK) e tag
  `pedido_id=<id do pedido no Firestore>`, gravada pela página ao criar o
  pedido e ao abrir “Meu pedido” com pedido ativo. É assim que o push de
  status chega só no aparelho daquele pedido.
- **Admin**: ao logar, external id = e-mail e tag `papel=admin`.
- **Entregador**: ao logar, external id = e-mail e tag `papel=entregador`.

No navegador/PWA a ponte não existe: as páginas conferem
`typeof window.AndroidPush` antes de chamar e as chamadas ao `/notify`
são fire-and-forget (falha de push nunca trava pedido nem mudança de
status).

### Eventos (`POST /notify`)

Corpo JSON simples: `{evento, pedidoId, numero, status?, tipo?}`.
Título e mensagem são montados no Worker (nenhum texto livre do cliente
entra no push):

| evento | quem chama | destino (tag) | aviso |
|---|---|---|---|
| `pedido_novo` | cliente, ao criar o pedido | `papel=admin` | “Pedido novo” — “Pedido #CL-XXXXXX chegou!” |
| `pedido_pronto` | Admin, ao marcar pronto (só entrega) | `papel=entregador` | “Pedido pronto para entrega” |
| `status_cliente` (`status`: `aceito`/`pronto`/`saiu`/`entregue`/`recusado`) | Admin (aceito/pronto/recusado/entregue-retirada) e entregador (saiu/entregue) | `pedido_id=<pedidoId>` | mensagem de status amigável em pt-BR (ex.: “Saiu para entrega”) |
| `chat_mensagem` (`autor`: `cliente`/`admin`/`entregador`) | quem enviou a mensagem no chat do pedido | os outros dois papéis (`pedido_id=<pedidoId>` e/ou `papel=admin`/`papel=entregador`) | “💬 Nova mensagem” — só avisa, **sem o conteúdo** da mensagem; no máximo 1 aviso a cada 10s por pedido+autor |

O Worker valida evento/status/tipo contra listas fechadas, o formato do
`pedidoId` e do `numero` (`CL-XXXXXX`), limita o corpo a 1 KB e chama a
API do OneSignal filtrando pela tag. O App ID do OneSignal é público e
fica no código; a **chave REST é secreta e nunca vai para o repositório**.

### Cadastrar a chave REST no Cloudflare (uma única vez)

Sem esse passo o push fica desligado (`/notify` responde `503`) e o site
funciona normal. Para ligar:

1. No **OneSignal** → app da Casa do Lanche → **Settings → Keys & IDs**,
   copie a **REST API Key**.
2. No **Cloudflare** → **Workers & Pages** → **cardapio-casa-do-lanche** →
   **Settings** → **Variables and Secrets** → **Add**.
3. Tipo **Secret**, nome exatamente `ONESIGNAL_REST_KEY`, valor = a chave
   REST copiada. Salve (**Deploy**/confirmar, se pedir; se aparecer
   **Retry deployment**, clique).
4. Pronto: os próximos pedidos/mudanças de status já disparam push.
   Não cole essa chave em código, no GitHub nem em chat.

### Push automático por horário (abertura / quase fechando / fechamento)

Além dos avisos de pedido, o Worker manda push para todos os clientes
(tag `papel=cliente`) em três momentos, via **Cron Trigger** do
Cloudflare (`[triggers]` no `wrangler.toml`, a cada 5 minutos):

| momento | aviso |
|---|---|
| abertura (padrão 18:00) | “A Casa do Lanche está aberta! 🍔 Faça seu pedido.” |
| 30 min antes de fechar (padrão 21:30) | “A Casa do Lanche está quase fechando! ⏰ Últimos pedidos até as 22:00.” |
| fechamento (padrão 22:00) | “A Casa do Lanche fechou por hoje. 🌙 Obrigado e até a próxima! Voltamos …” |

Quem decide é o Worker, a cada disparo do cron: ele lê a config real da
loja no Firestore (`cardapio_produtos/config-loja`, leitura pública) e
só envia se hoje for dia de trabalho, sem pausa ativa nem data pausada,
respeitando abertura/fechamento configurados no Admin (mudou o horário
no Admin, o push acompanha; o horário da mensagem de “quase fechando” e
o próximo dia de abertura na de fechamento são dinâmicos). Os horários
são os de Pirapemas-MA (America/Sao_Paulo, UTC-3).

Sem duplicar: cada aviso só sai na janela de 5 minutos que começa no seu
horário — um único disparo do cron cai nela por dia. Se um disparo
atrasar além da janela, o aviso daquele dia é pulado (melhor pular do
que avisar atrasado). Sem o segredo `ONESIGNAL_REST_KEY`, nada é enviado
e o site funciona normal, igual ao `/notify`.

> O cron entra no ar junto com o deploy conectado ao GitHub: ao subir o
> `wrangler.toml` novo, o Cloudflare aplica os Cron Triggers no deploy.
> Para conferir: Cloudflare → Workers & Pages → cardapio-casa-do-lanche
> → Settings → Triggers (deve listar `*/5 * * * *`).

### Limite da proteção do `/notify`

O endpoint não tem autenticação (as páginas do cliente não têm login):
quem conhecer a URL poderia disparar esses avisos **fixos** (só os
eventos e textos acima, para as tags acima — não dá para mandar texto
livre nem para outra pessoa). Para o tamanho do negócio o risco é
aceito; a mitigação futura, se um dia incomodar, é exigir um token no
endpoint (ou validar o pedido no Firestore antes de enviar).


## Chat temporário por pedido

Cada pedido tem um chat próprio (cliente, Admin e entregador na mesma
conversa), guardado na subcoleção `pedidos/{id}/mensagens` do Firestore
(texto de até 500 caracteres, autor, nome de exibição e horário).

- **Cliente**: botão “💬 Conversar sobre este pedido” no detalhe do
  pedido (sem login; identificado pelo pedido salvo no aparelho), com
  selo de mensagens não lidas no botão e no card da lista “Meus pedidos”.
  Pedido Pix ainda não pago não tem chat — a loja nem viu o pedido.
- **Admin**: botão “💬 Chat” em cada pedido, com selo de não lidas.
- **Entregador**: botão “💬 Chat” nos pedidos prontos, nos que estão com
  ele e nos entregues recentes, também com selo de não lidas.
- Tudo em tempo real (`onSnapshot`, últimas 50 mensagens por pedido).
- Mensagem nova dispara push `chat_mensagem` para os outros dois papéis
  (só o aviso, sem o texto da mensagem).

**Temporário de verdade:** o chat fica aberto enquanto o pedido está em
andamento (`aguardando`/`aceito`/`pronto`/`saiu` — a regra do Firestore
confere o status do pedido e barra escrita fora disso). Depois de
entregue/recusado/cancelado, vira **somente leitura por 24h** e então
some da interface (“Chat encerrado”). As mensagens são **apagadas pelo
cron do Worker após 7 dias** do fim do pedido — isso usa o segredo
`FIREBASE_SERVICE_ACCOUNT_JSON` (o mesmo do Pix); sem ele, nada é
apagado no banco, o chat apenas some da interface.

> ⚠️ **Limitação de segurança (honesta):** o cliente não tem login, então
> a regra prática é: quem conhecer o **ID do pedido** (20 caracteres
> aleatórios, guardado só no aparelho de quem pediu e nos painéis da
> equipe) consegue ler a conversa e escrever nela como “cliente”
> enquanto o pedido está em andamento. As mitigações são o ID longo e
> não adivinhável, texto limitado a 500 caracteres, escrita só com o
> pedido em andamento e autor `admin`/`entregador` exigindo login da
> equipe. Não compartilhe links/prints com o ID do pedido. Se um dia
> isso incomodar, o caminho é login do cliente (Firebase Auth) amarrado
> ao pedido.

Para o chat funcionar é preciso publicar a regra da subcoleção
`mensagens` (bloco dentro de `match /pedidos/{pedido}` nas regras
acima, trocando `ENTREGADOR_EMAIL_AQUI` pelo e-mail do entregador).
Sem ela, os painéis mostram “chat ainda não ativado” e o resto do
sistema segue normal.

## Pagamento Pix (Mercado Pago)

Cliente escolhe Dinheiro ou Pix na sacola. Dinheiro: fluxo de sempre, cai no
Admin na hora. Pix: o pedido nasce `aguardando_pagamento` (**invisível** no
Admin e no entregador, sem push de pedido novo), o Worker gera a cobrança no
Mercado Pago (Orders API, `POST /v1/orders`) (QR Code + copia e cola, tela igual ao modelo aprovado) e o
cliente tem **15 minutos** para pagar. O Mercado Pago avisa o Worker
(webhook), o Worker **confere o pagamento direto na API do Mercado Pago**
(nunca confia só no aviso) e só então o pedido vira `aguardando` com selo
**"Pago no Pix ✅"**, disparando o push de pedido novo no Admin e o de
"Pagamento confirmado" no cliente. Não pagou em 15 minutos: o pedido vira
`cancelado` sozinho (cron de 5 min + consulta de status) e o Admin nunca vê.
Se o pagamento cair atrasado depois do cancelamento, o pedido é resgatado
(dinheiro recebido não se perde). No entregador, pedido Pix mostra
"Pago no Pix ✅ — não receber nada". O cliente informa um e-mail no Pix
(exigência do Mercado Pago para o comprovante).

**Comprovante Pix no pedido:** quando o pagamento confirma, o Worker grava
no documento do pedido os dados vindos da API do Mercado Pago —
`pixValorPagoCentavos` (valor pago), `pixConfirmadoEm` (data/hora da
confirmação), `pixPagamentoId` (ID do pagamento/order), `pixPagadorNome`
(nome do pagador, quando a API fornece) e `pixMetodo: "pix"`. O Admin
mostra o bloco **"💠 Comprovante Pix"** no card do pedido (valor, hora,
pagador, método e ID), o entregador vê um resumo curto (valor + hora,
mantendo "não receber nada") e o cliente vê "Pagamento confirmado ✅" com
valor/hora no detalhe do pedido. Pedido Pix antigo, pago antes desses
campos existirem, exibe o comprovante com o que tiver (total/`pagoEm`/
`pagamentoId`) e é completado na próxima sincronização com o Mercado Pago,
sem push novo.

Endpoints do Worker: `GET /pix/config` (a tela só habilita o Pix se os
segredos estiverem cadastrados; sem eles, "Pix em breve" e o dinheiro segue
normal), `POST /pix/criar`, `POST /pix/status` (botão "Já paguei" + polling)
e `POST /pix/webhook`. O valor cobrado é sempre o `total` do pedido lido no
Firestore, nunca um valor vindo do navegador.

### Configurar o Mercado Pago (uma única vez)

1. Tenha uma conta no **Mercado Pago** com **chave Pix cadastrada** (sem
   chave Pix, a cobrança não gera).
2. Acesse **Mercado Pago Developers → Suas integrações → Criar aplicação**
   (nome: Casa do Lanche; solução: **Checkout Transparente**; tipo de API: **API de Orders** — a API de Payments está sendo descontinuada).
3. Na aplicação, abra **Credenciais de produção** e copie o
   **Access Token** (começa com `APP_USR-`). Ele é secreto: não cole em
   código, no GitHub nem em chat.
4. No **Cloudflare** → **Workers & Pages** → **cardapio-casa-do-lanche** →
   **Settings** → **Variables and Secrets** → **Add**: tipo **Secret**,
   nome exatamente `MERCADO_PAGO_ACCESS_TOKEN`, valor = Access Token copiado.
5. Ainda no Cloudflare, cadastre outro **Secret** chamado exatamente
   `FIREBASE_SERVICE_ACCOUNT_JSON`, com o conteúdo inteiro do arquivo JSON
   da conta de serviço do Firebase (o mesmo arquivo baixado em Firebase
   Console → Configurações do projeto → Contas de serviço → Gerar nova chave
   privada). É com ele que o Worker marca o pedido como pago no Firestore.
   Não cole esse arquivo em código, no GitHub nem em chat.
6. No **Mercado Pago Developers → sua aplicação → Webhooks** (Notificações),
   cadastre a URL de produção:
   `https://cardapio-casa-do-lanche.kevennathy.workers.dev/pix/webhook`
   e marque o evento **Order (Mercado Pago)** (tópico `orders`/`order` da
   Orders API — não é o evento Pagamentos/`payment` da API antiga). Salve.
   Na Orders API não existe `notification_url` por cobrança: o webhook é
   esse cadastro único no painel.
7. Confira a **regra do Firestore** atualizada (bloco `pedidos` acima):
   ela precisa aceitar a criação `aguardando_pagamento` + `pix`. Sem isso,
   o pedido Pix não grava.
8. Teste: faça um pedido Pix pequeno pelo app, pague, e confira que ele só
   aparece no Admin **depois** do pagamento, com o selo "Pago no Pix ✅".
   A taxa do Mercado Pago por Pix recebido é descontada pela plataforma
   conforme o plano da conta.

> Observação: a order no Mercado Pago é criada com `expiration_time` de
> 30 min (`PT30M`), mas o prazo que vale no app é 15 min —
> passado isso o pedido é cancelado aqui; se o cliente pagar depois, o
> pedido é resgatado e liberado normalmente.


### Notificações urgentes (heads-up)

Todos os pushes (pedido novo, pedido pronto, status/pagamento confirmado e
avisos de horário) vão com **prioridade alta** e no canal Android
`casa_do_lanche_urgente`, criado pelos APKs com **importância alta, som e
vibração** — a notificação desce na frente da tela (heads-up), com ícone de
hambúrguer da Casa do Lanche e cor amarela da marca. Quem já tinha o app
instalado deve instalar a versão nova por cima: o canal é novo (id novo),
então já nasce com importância alta. Se mesmo assim não descer, confira em
Configurações do Android → Apps → Casa do Lanche → Notificações: o canal
"Pedidos e avisos urgentes" precisa estar ligado, com som, e o modo Não
perturbe desligado.

## Aviso de atualização dos APKs

Quem usa o APK fica sabendo de versão nova dentro do próprio app: cada
página lê a versão instalada do user-agent (`CasaDoLancheApp/x.y`,
`CasaDoLancheAdminApp/x.y`, `CasaDoLancheEntregadorApp/x.y`, gravado no
APK) e compara com o arquivo `versoes.json` na raiz do site. Se houver
versão maior, aparece uma faixa discreta "Nova versão disponível —
Atualizar" que baixa o APK certo; dá para dispensar por 3 dias. No
navegador comum o aviso não aparece (lá já existe o botão de baixar o
app). Quase tudo atualiza sozinho sem APK novo, porque o app abre o
site; APK novo só é preciso ao mudar ícone, nome ou notificações.

**Para publicar uma versão nova de um APK:**

1. Gere o APK com `versionName`/`versionCode` maiores e o user-agent
   atualizado com a nova versão (ex.: `CasaDoLancheApp/1.6`).
2. Substitua o arquivo na raiz do repositório (`CasaDoLanche.apk`,
   `CasaDoLancheAdmin.apk` ou `CasaDoLancheEntregador.apk`).
3. Atualize a versão correspondente no `versoes.json` e publique.

A ordem importa: primeiro o APK novo no ar, depois o bump no
`versoes.json` — senão o aviso aponta para o APK antigo. Versões
vigentes: cliente 1.5, Admin 1.4, entregador 1.4.
