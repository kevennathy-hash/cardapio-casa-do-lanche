# Cardápio Digital — Casa do Lanche (Pirapemas-MA)

Cardápio digital com sacola e pedido pelo WhatsApp, hospedado na Cloudflare Pages
a partir deste repositório (sem comando de build, diretório de saída `/`).

- `index.html` — cardápio do cliente. Lê os produtos do Firestore em tempo real
  (coleção `cardapio_produtos`); se o Firestore falhar ou estiver vazio, usa os
  produtos embutidos no próprio arquivo (fallback).
- `admin.html` — página separada de edição: foto, preço, unidades em estoque,
  ativo/esgotado e sabores/tipos (refrigerantes, sucos etc.). O que salvar aqui
  vale na hora para todos os clientes.

Funcionamento: quinta a domingo, 18h às 22h (America/Sao_Paulo), com bloqueio
de pedidos fora do horário (dias/horário/pausas editáveis no Admin).
Entrega R$ 3,00 com pedido mínimo padrão de R$ 15,00 (editável no Admin;
retirada sem taxa e sem mínimo). Cliente tem busca, favoritos (localStorage),
seção "Mais vendidos" (marcada no Admin) e pode instalar como app (PWA:
`manifest.webmanifest` + `sw.js` network-first + ícones da logo).
Admin avisa estoque baixo (≤5) e esgotados.
Pedidos pelo WhatsApp (98) 98449-2232. Imagens meramente ilustrativas.

## Primeiro acesso ao Admin (uma única vez)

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

Leitura pública só do cardápio; escrita só para quem estiver logado:

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /cardapio_produtos/{produto} {
      allow read: if true;
      allow write: if request.auth != null;
    }
    match /{document=**} {
      allow read, write: if false;
    }
  }
}
```

> ⚠️ Se esse banco já tiver outras coleções em uso (app de delivery), **não
> apague as regras existentes**: adicione apenas o bloco
> `match /cardapio_produtos/{produto} { ... }` dentro das regras atuais.

## Como funciona a edição

- **Foto**: enviada pelo Admin, comprimida no navegador e salva no Firestore
  (sem Firebase Storage/Blaze). Produto sem foto usa a foto padrão embutida.
- **Unidades**: estoque por produto. Vazio = sem controle. Com 0 (ou produto
  inativo) aparece **Esgotado** e não entra na sacola; a sacola nunca passa
  do estoque.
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
