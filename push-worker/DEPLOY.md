# Deploy do hydra-push-worker (sem segredos no repo)

Esta pasta é pública-segura: só código, `wrangler.toml` com variáveis
públicas (App ID do OneSignal e project ID do Firebase, que já vão no app)
e este guia. Os 2 segredos (`ONESIGNAL_REST_API_KEY` e
`FIREBASE_SERVICE_ACCOUNT_JSON`) NUNCA entram aqui — só como Secrets do
Worker no painel da Cloudflare (ou `wrangler secret put`).

## Caminho recomendado: Cloudflare importa do GitHub

Pré-requisito: esta pasta precisa estar no repo `rafaelmugen-ops/hydra-app`
como `push-worker/` na branch principal (upload pela web do GitHub:
Add file → Upload files → arrastar a pasta `push-worker` inteira).

1. Cloudflare → Workers & Pages → Create → **Import a repository**
   (Workers Builds) → conectar GitHub → repo `rafaelmugen-ops/hydra-app`.
2. Project name: `hydra-push-worker` (igual ao `name` do wrangler.toml).
3. Production branch: a principal do repo (confirmar, ex. `main`).
4. **Root directory: `push-worker`** ← essencial; sem isso o build olha a
   raiz do repo (o app) e não acha o `wrangler.toml` do worker.
5. Build command: vazio (ou `npm ci`). Deploy command: `npx wrangler deploy`
   (wrangler fixado em devDependencies + package-lock).
6. Se a tela oferecer build watch paths, incluir `push-worker/*` para o
   worker não redeployar a cada release do app (inofensivo se redeployar).
7. Deploy. O cron de 1 min (`[triggers]` no wrangler.toml) entra junto.
8. Worker → Settings → Variables and Secrets → Add → **Secret**:
   - `ONESIGNAL_REST_API_KEY` (OneSignal → hydra App → Settings →
     API keys and IDs → REST API Key)
   - `FIREBASE_SERVICE_ACCOUNT_JSON` (JSON inteiro da conta de serviço
     do Firebase, colado direto no campo de segredo)
   Colar direto painel→painel, sem passar por chat, arquivo ou repo.
9. Redeploy uma vez após cadastrar os segredos (Deployments → Retry/Redeploy
   ou push qualquer em `push-worker/`), para garantir a versão com segredos.

Vantagem: sem token de API circulando, deploy automático a cada mudança
em `push-worker/`, histórico no GitHub.

## Alternativa: wrangler com token (só se o import travar)

Rafael cria token na Cloudflare (My Profile → API Tokens → template
"Edit Cloudflare Workers"), guarda no Secure Vault — nunca no chat/repo.
Com `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` no ambiente:

```sh
cd push-worker
npm ci && npm test
npx wrangler secret put ONESIGNAL_REST_API_KEY
npx wrangler secret put FIREBASE_SERVICE_ACCOUNT_JSON
npx wrangler deploy
```

Mais manuseio de credencial que o import do GitHub; usar só como plano B.

## Alternativa rápida: colar no painel

Workers & Pages → Create Worker → colar `src/worker.js` no editor,
adicionar cron `* * * * *`, as 3 variáveis públicas do wrangler.toml e os
2 segredos. Funciona, mas perde versionamento e o deploy automático.

## Ordem de ativação

- O aviso de reset de SazonCoins (8h SP) funciona assim que o worker subir,
  mesmo antes da próxima versão do app.
- Evento/curtida/comentário/@todos só enfileiram depois da versão do app
  com `push-fila.ts` + regras novas publicadas. Ideal: worker no ar no
  mesmo dia dessa versão; se `pushFila` acumular pedidos velhos, limpar a
  coleção antes de ligar para não chegar lote atrasado.
- Teste: criar evento → push em ~1 min; outra conta curte/comenta → push;
  conferir status `enviado` em `pushFila`.
