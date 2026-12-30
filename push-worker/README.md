# Push automático da Hydra — plano executável

Pedido do Rafael (2026-12-30): criou evento → notificação; curtiram ou
comentaram seu post → notificação; limite de SazonCoins resetou →
notificação no celular. Tudo automático, sem Blaze.

## Arquitetura escolhida: fila validada + Cloudflare Worker (grátis)

```
App (evento/curtida/comentário)
  └─ grava pedido em Firestore pushFila/{id determinístico}
       └─ Cloudflare Worker, cron de 1 min, com 2 segredos:
            1. confere a ação REAL no Firestore (conta de serviço)
            2. respeita preferência/suspensão do destinatário
            3. envia via OneSignal REST (external_id = uid)
Reset de SC: o próprio worker, 1x/dia a partir das 8h (SP), estado em
pushEstado/resetSc. Clique abre o post/comentário (data + URL já tratados
no app desde a v2.63/v2.64).
```

Por que assim:
- **Anti-forja**: o texto nunca vem do cliente e o worker verifica evento/
  curtida/comentário de verdade. Quem tentar forjar pedido só consegue
  disparar notificação de algo que realmente aconteceu. Id determinístico
  (`curtida-post-{post}-{uid}`) impede renotificar ao descurtir/curtir.
- **Sem Blaze**: Firestore triggers/Cloud Functions exigiriam Blaze (pausado
  pela retenção de R$ 125). Worker externo faz o mesmo papel de graça.
- **Custo**: Cloudflare Workers free = 100 mil req/dia; cron de 1 min =
  1.440 execuções/dia. Firestore: fila vazia = 2 consultas/min (~2.880
  leituras/dia, dentro das 50 mil gratuitas). Evento/reset leem ~100
  usuários + preferências, poucas vezes ao dia.
- **Latência**: até ~1 min (cron). Aceitável para o clã.

Alternativas avaliadas:
- **GitHub Actions cron**: grátis, mas mínimo de 5 min, atrasos frequentes
  em repo público e segredos no repo do app. Pior que o Worker.
- **Polling direto (diff de posts/likes)**: curtida não tem timestamp nem
  `updatedAt`; escanear posts a cada minuto estoura leitura gratuita.
  A fila resolve sem mudar o schema dos posts.
- **Blaze + Cloud Functions** (`functions/` já existe p/ evento/versão):
  seria o caminho "oficial" e instantâneo, mas depende de cartão/Blaze.
  Se um dia ativar, a fila/worker podem ser aposentados.

## O que já está pronto neste pacote

- `src/worker.js` — worker completo (fila, validação, OneSignal, reset SC).
- `wrangler.toml` — cron `* * * * *`, App ID/project públicos, hora do reset.
- `test/` — `npm test` cobre textos e fuso.
- App (`hydra-app/src/push-fila.ts` + chamadas em `App.tsx`): enfileira ao
  criar evento, curtir post/comentário e comentar. Best-effort, não quebra
  nada se o worker ainda não existir.
- Regras (`hydra-app/firestore.rules`): `pushFila` só o actor cria, ninguém
  lê/edita; `pushEstado` fechado. **Publicar junto da próxima versão.**

## O que o Rafael precisa fornecer (via Secure Vault, nunca no chat/repo)

1. **Conta Cloudflare gratuita** (cloudflare.com) — login dele; o deploy é
   feito logado nela. Não precisa cartão nem domínio próprio
   (`hydra-push-worker.<conta>.workers.dev` basta; ninguém acessa a URL).
2. **REST API Key do OneSignal**: painel → app "hydra App" → Settings →
   API keys and IDs → REST API Key. Guardar no Secure Vault; ela entra só
   como segredo do Worker (`wrangler secret put ONESIGNAL_REST_API_KEY`).
3. **JSON da conta de serviço do Firebase**: Console Firebase → ⚙️
   Configurações do projeto → Contas de serviço → Gerar nova chave privada.
   É a MESMA chave que ele já enviou ao OneSignal para o FCM. Guardar no
   Secure Vault; entra só como segredo
   (`wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON`).
   ⚠️ Essa chave dá acesso admin ao Firestore: só no cofre e no Worker.
   Se vazar um dia: revogar no Google Cloud → IAM → Contas de serviço.

Nada disso vai para o app, para o GitHub ou para o chat.

## Ativação (depois dos itens acima, ~10 min)

```sh
cd ~/workspace/hydra-push-worker
npm test
npx wrangler login            # conta Cloudflare do Rafael
npx wrangler secret put ONESIGNAL_REST_API_KEY
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON   # colar o JSON inteiro
npx wrangler deploy
```

Ordem segura de lançamento:
1. Publicar regras novas + versão do app com `push-fila.ts` (fila começa a
   encher; sem worker, pedidos só acumulam como `pendente`, sem erro p/ o
   membro).
2. Deploy do worker → ele processa a fila acumulada. ⚠️ Se acumular muita
   coisa velha, limpar `pushFila` antes de ligar (ou aceitar um lote de
   notificações atrasadas). Ideal: worker no ar no mesmo dia da versão.
3. Teste real: Rafael cria evento de teste → chega push em ~1 min; outra
   conta curte/comenta post dele → chega; conferir `pushFila` com
   status `enviado` e contagem.

## Limites honestos

- Só recebe quem ligou notificações E tem aparelho inscrito no OneSignal
  (hoje 6 inscrições). O gargalo continua sendo o pessoal ligar.
- Android com preferência desligada no Perfil não recebe (worker confere a
  preferência, mesmo com o aparelho inscrito no OneSignal).
- Reset de SC avisa às 8h (configurável em `RESET_SC_HORA_SP`), não à
  meia-noite, para não acordar o clã. Mudar = editar `wrangler.toml` e
  redeploy.
- Falha de envio: até 5 tentativas com status na fila; depois fica `erro`
  para inspeção. Duplicidade só se o worker cair entre enviar e marcar —
  janela de segundos, impacto: 1 notificação repetida.
