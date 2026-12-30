// Remetente automático de push da Hydra — Cloudflare Worker (grátis, sem Blaze).
//
// Como funciona (anti-forja):
// - O app só grava um pedido em pushFila/{idDeterministico} ao criar evento,
//   curtir ou comentar (regras: actorUid == uid autenticado, ninguém lê/edita).
// - Este worker (cron de 1 min) CONFERE a ação real no Firestore com a conta
//   de serviço antes de enviar: evento existe e foi criado pelo actor, a
//   curtida está no array likes, o comentário é do actor. Pedido forjado ou
//   repetido não gera push (id determinístico + status enviado).
// - Texto da notificação é montado AQUI, nunca vem do cliente.
// - Respeita users/{uid}/privado/notificacoes.ativo e conta suspensa.
// - Reset diário de SazonCoins: 1x/dia a partir de RESET_SC_HORA_SP
//   (padrão 8h America/Sao_Paulo — resetou à meia-noite, avisa de manhã).
//
// Segredos (wrangler secret put, NUNCA no repo/app):
//   ONESIGNAL_REST_API_KEY        chave REST do app OneSignal "hydra App"
//   FIREBASE_SERVICE_ACCOUNT_JSON JSON da conta de serviço do Firebase
// Variáveis públicas (wrangler.toml): ONESIGNAL_APP_ID, FIREBASE_PROJECT_ID.

const TIPOS = new Set(['evento', 'curtida_post', 'curtida_comentario', 'comentario',
  'mencao_post', 'mencao_comentario',
  'mencao_todos_post', 'mencao_todos_comentario']);

/* ---------------- textos (puros, testáveis) ---------------- */

export function montarNotificacao(tipo, d) {
  switch (tipo) {
    case 'evento':
      return {
        titulo: 'Novo evento da Hydra',
        texto: `${d.titulo}${d.quando ? ` — ${d.quando}` : ''}. Confirme sua presença no app!`,
        data: { type: 'event', eventId: d.eventId },
        url: 'https://app.clanhydra.com.br/',
      };
    case 'curtida_post':
      return {
        titulo: 'Curtida na Hydra',
        texto: `${d.actorNick} curtiu seu post`,
        data: { postId: d.postId },
        url: `https://app.clanhydra.com.br/?post=${encodeURIComponent(d.postId)}`,
      };
    case 'curtida_comentario':
      return {
        titulo: 'Curtida na Hydra',
        texto: `${d.actorNick} curtiu seu comentário`,
        data: { postId: d.postId, commentId: d.commentId },
        url: `https://app.clanhydra.com.br/?post=${encodeURIComponent(d.postId)}&comment=${encodeURIComponent(d.commentId)}`,
      };
    case 'comentario':
      return {
        titulo: 'Comentário na Hydra',
        texto: `${d.actorNick} ${d.ehResposta ? 'respondeu seu comentário' : 'comentou seu post'}${d.trecho ? `: “${d.trecho}”` : ''}`,
        data: { postId: d.postId, commentId: d.commentId },
        url: `https://app.clanhydra.com.br/?post=${encodeURIComponent(d.postId)}&comment=${encodeURIComponent(d.commentId)}`,
      };
    case 'mencao_post':
      return {
        titulo: 'Marcação na Hydra',
        texto: `${d.actorNick} marcou você num post${d.trecho ? `: “${d.trecho}”` : ''}`,
        data: { postId: d.postId },
        url: `https://app.clanhydra.com.br/?post=${encodeURIComponent(d.postId)}`,
      };
    case 'mencao_comentario':
      return {
        titulo: 'Marcação na Hydra',
        texto: `${d.actorNick} marcou você num comentário${d.trecho ? `: “${d.trecho}”` : ''}`,
        data: { postId: d.postId, commentId: d.commentId },
        url: `https://app.clanhydra.com.br/?post=${encodeURIComponent(d.postId)}&comment=${encodeURIComponent(d.commentId)}`,
      };
    case 'mencao_todos_post':
      return {
        titulo: 'Marcação na Hydra',
        texto: `${d.actorNick} marcou todos num post${d.trecho ? `: “${d.trecho}”` : ''}`,
        data: { postId: d.postId },
        url: `https://app.clanhydra.com.br/?post=${encodeURIComponent(d.postId)}`,
      };
    case 'mencao_todos_comentario':
      return {
        titulo: 'Marcação na Hydra',
        texto: `${d.actorNick} marcou todos num comentário${d.trecho ? `: “${d.trecho}”` : ''}`,
        data: { postId: d.postId, commentId: d.commentId },
        url: `https://app.clanhydra.com.br/?post=${encodeURIComponent(d.postId)}&comment=${encodeURIComponent(d.commentId)}`,
      };
    case 'reset_sc':
      return {
        titulo: 'Limite de SazonCoins redefinido',
        texto: 'Seu limite diário resetou: 150 SC base, até 200 com as missões do dia. Bora jogar!',
        data: { type: 'reset_sc' },
        url: 'https://app.clanhydra.com.br/',
      };
    default:
      return null;
  }
}

export function trecho(texto, max = 80) {
  const t = String(texto ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** O texto marca @nick (nick inteiro, sem acento/caixa, fora de link)? */
export function textoMencionaNick(texto, nick) {
  if (!texto || !nick) return false;
  const norm = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const semLinks = norm(texto).replace(/\b(?:https?:\/\/|www\.)[^\s<>"']+/gi, ' ');
  const alvo = '@' + norm(nick);
  let i = semLinks.indexOf(alvo);
  while (i >= 0) {
    const antes = i === 0 ? ' ' : semLinks[i - 1];
    const depois = semLinks[i + alvo.length] ?? ' ';
    if (/[\s(]/.test(antes) && !/[\p{L}\p{N}_]/u.test(depois)) return true;
    i = semLinks.indexOf(alvo, i + 1);
  }
  return false;
}

export function formatarQuando(startsAt) {
  const data = new Date(startsAt);
  if (Number.isNaN(data.getTime())) return '';
  return data.toLocaleString('pt-BR', {
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    timeZone: 'America/Sao_Paulo',
  });
}

/** Data/hora atuais em America/Sao_Paulo: { dia: 'YYYY-MM-DD', hora: 0-23 }. */
export function agoraSP(agora = new Date()) {
  const partes = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', hour12: false,
  }).formatToParts(agora);
  const p = Object.fromEntries(partes.map((x) => [x.type, x.value]));
  return { dia: `${p.year}-${p.month}-${p.day}`, hora: Number(p.hour) % 24 };
}

/* ---------------- Firestore REST (conta de serviço) ---------------- */

function b64url(bytes) {
  let bin = '';
  new Uint8Array(bytes).forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function tokenGoogle(env) {
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT_JSON);
  const agora = Math.floor(Date.now() / 1000);
  const cab = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const corpo = b64url(new TextEncoder().encode(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: agora, exp: agora + 3600,
  })));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const chave = await crypto.subtle.importKey(
    'pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
  );
  const assinatura = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5', chave, new TextEncoder().encode(`${cab}.${corpo}`),
  );
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${cab}.${corpo}.${b64url(assinatura)}`,
    }),
  });
  if (!resp.ok) throw new Error(`OAuth Google falhou: ${resp.status}`);
  return (await resp.json()).access_token;
}

function decodificar(valor) {
  if (!valor || typeof valor !== 'object') return undefined;
  if ('stringValue' in valor) return valor.stringValue;
  if ('booleanValue' in valor) return valor.booleanValue;
  if ('integerValue' in valor) return Number(valor.integerValue);
  if ('doubleValue' in valor) return valor.doubleValue;
  if ('timestampValue' in valor) return valor.timestampValue;
  if ('nullValue' in valor) return null;
  if ('arrayValue' in valor) return (valor.arrayValue.values ?? []).map(decodificar);
  if ('mapValue' in valor) return decodificarCampos(valor.mapValue.fields ?? {});
  return undefined;
}
function decodificarCampos(fields = {}) {
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decodificar(v)]));
}
function codificar(valor) {
  if (typeof valor === 'string') return { stringValue: valor };
  if (typeof valor === 'boolean') return { booleanValue: valor };
  if (Number.isInteger(valor)) return { integerValue: String(valor) };
  if (valor === null) return { nullValue: null };
  throw new Error(`Tipo não suportado na escrita: ${typeof valor}`);
}

class Firestore {
  constructor(env, token) {
    this.projeto = env.FIREBASE_PROJECT_ID;
    this.base = `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
    this.token = token;
  }
  async chamar(caminho, opcoes = {}) {
    const resp = await fetch(`${this.base}${caminho}`, {
      ...opcoes,
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
    });
    if (resp.status === 404) return null;
    if (!resp.ok) throw new Error(`Firestore ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
    return resp.json();
  }
  async ler(caminhoDoc) {
    const doc = await this.chamar(`/${caminhoDoc}`);
    return doc ? { id: doc.name.split('/').pop(), ...decodificarCampos(doc.fields) } : null;
  }
  async listar(colecao, pageSize = 300) {
    const docs = [];
    let pageToken = '';
    do {
      const r = await this.chamar(
        `/${colecao}?pageSize=${pageSize}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
      );
      (r?.documents ?? []).forEach((doc) => {
        docs.push({ id: doc.name.split('/').pop(), ...decodificarCampos(doc.fields) });
      });
      pageToken = r?.nextPageToken ?? '';
    } while (pageToken);
    return docs;
  }
  async consultar(colecao, campo, valor, limite = 50) {
    const r = await this.chamar(':runQuery', {
      method: 'POST',
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: colecao }],
          where: {
            fieldFilter: {
              field: { fieldPath: campo }, op: 'EQUAL', value: codificar(valor),
            },
          },
          limit: limite,
        },
      }),
    });
    return (r ?? []).filter((x) => x.document).map((x) => ({
      id: x.document.name.split('/').pop(),
      ...decodificarCampos(x.document.fields),
    }));
  }
  async gravar(caminhoDoc, campos) {
    const mascara = Object.keys(campos)
      .map((k) => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
    await this.chamar(`/${caminhoDoc}?${mascara}`, {
      method: 'PATCH',
      body: JSON.stringify({
        // name é obrigatório no corpo do PATCH REST; sem ele a escrita
        // falha e o estado nunca era gravado (spam a cada minuto).
        name: `projects/${this.projeto}/databases/(default)/documents/${caminhoDoc}`,
        fields: Object.fromEntries(Object.entries(campos).map(([k, v]) => [k, codificar(v)])),
      }),
    });
  }
  /** Cria documento só se não existir (reivindicação atômica). false = já existia. */
  async criarSeNaoExiste(colecao, id, campos) {
    const resp = await fetch(`${this.base}/${colecao}?documentId=${encodeURIComponent(id)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: Object.fromEntries(Object.entries(campos).map(([k, v]) => [k, codificar(v)])),
      }),
    });
    if (resp.status === 409) return false;
    if (!resp.ok) throw new Error(`Firestore ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
    return true;
  }
}

/* ---------------- OneSignal ---------------- */

async function enviarOneSignal(env, uids, notificacao, chaveIdempotencia = null) {
  let entregues = 0;
  for (let i = 0; i < uids.length; i += 500) {
    const lote = uids.slice(i, i + 500);
    const resp = await fetch('https://api.onesignal.com/notifications', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Key ${env.ONESIGNAL_REST_API_KEY}`,
        ...(chaveIdempotencia ? { 'Idempotency-Key': `${chaveIdempotencia}-${i}` } : {}),
      },
      body: JSON.stringify({
        app_id: env.ONESIGNAL_APP_ID,
        target_channel: 'push',
        include_aliases: { external_id: lote },
        headings: { pt: notificacao.titulo, en: notificacao.titulo },
        contents: { pt: notificacao.texto, en: notificacao.texto },
        data: notificacao.data,
        url: notificacao.url,
      }),
    });
    const corpo = await resp.json().catch(() => ({}));
    // OneSignal responde 200 com id/recipients E errors parcial (ex.:
    // external_ids inválidos num envio p/ todos) DEPOIS de entregar.
    // Tratar isso como falha fazia a fila reenviar a cada minuto (spam
    // @todos 5x). Com id presente = enviado; só falha sem id.
    if (!resp.ok || !corpo.id) {
      throw new Error(`OneSignal ${resp.status}: ${JSON.stringify(corpo).slice(0, 300)}`);
    }
    if (corpo.errors) console.warn('OneSignal erro parcial (entregue)', JSON.stringify(corpo.errors).slice(0, 300));
    entregues += corpo.recipients ?? 0;
  }
  return entregues;
}

/* ---------------- destinatários ---------------- */

async function podeReceber(db, uid) {
  const [usuario, pref] = await Promise.all([
    db.ler(`users/${uid}`),
    db.ler(`users/${uid}/privado/notificacoes`),
  ]);
  return Boolean(usuario && usuario.suspenso !== true && pref?.ativo === true);
}

async function todosQuePodemReceber(db, excluirUid = null) {
  const usuarios = await db.listar('users');
  const candidatos = usuarios.filter((u) => u.id !== excluirUid && u.suspenso !== true);
  const prefs = await Promise.all(
    candidatos.map((u) => db.ler(`users/${u.id}/privado/notificacoes`).catch(() => null)),
  );
  return candidatos.filter((_, i) => prefs[i]?.ativo === true).map((u) => u.id);
}

/* ---------------- fila ---------------- */

async function processarPedido(env, db, pedido, enviar = enviarOneSignal) {
  const { tipo, actorUid } = pedido;
  if (!TIPOS.has(tipo) || typeof actorUid !== 'string' || !actorUid) {
    return { descartar: 'pedido inválido' };
  }
  const actor = await db.ler(`users/${actorUid}`);
  if (!actor || actor.suspenso === true) return { descartar: 'actor inexistente/suspenso' };
  const actorNick = actor.nick ?? 'Um membro';

  if (tipo === 'evento') {
    const evento = await db.ler(`events/${pedido.eventId}`);
    if (!evento || evento.createdByUid !== actorUid) return { descartar: 'evento não confere' };
    const uids = await todosQuePodemReceber(db, actorUid);
    const n = montarNotificacao('evento', {
      titulo: evento.title, quando: formatarQuando(evento.startsAt), eventId: pedido.eventId,
    });
    return { enviados: uids.length ? await enviar(env, uids, n, pedido.id) : 0 };
  }

  if (tipo === 'mencao_todos_post' || tipo === 'mencao_todos_comentario') {
    // @todos é só de fundador: cargo + campo + texto conferidos aqui,
    // pedido forjado de não-fundador não avisa ninguém.
    if (actor.cargo !== 'fundador') return { descartar: '@todos só de fundador' };
    const alvo = tipo === 'mencao_todos_post'
      ? await db.ler(`posts/${pedido.postId}`)
      : await db.ler(`comments/${pedido.commentId}`);
    if (!alvo || alvo.authorUid !== actorUid || alvo.mencionaTodos !== true
      || !/(^|[\s(])@todos(?=$|[\s).,!?:;])/i.test(alvo.text ?? '')
      || (tipo === 'mencao_todos_comentario' && alvo.postId !== pedido.postId)) {
      return { descartar: '@todos não confere' };
    }
    const uids = await todosQuePodemReceber(db, actorUid);
    const n = montarNotificacao(tipo, {
      actorNick, postId: pedido.postId, commentId: pedido.commentId,
      trecho: trecho(alvo.text),
    });
    return { enviados: uids.length ? await enviar(env, uids, n, pedido.id) : 0 };
  }

  if (tipo === 'mencao_post' || tipo === 'mencao_comentario') {
    // Marcação individual: destino vem do pedido, mas só recebe se o
    // conteúdo real (do actor) marcar o nick ATUAL dele — pedido
    // forjado apontando p/ qualquer uid não vira push.
    const destino = pedido.destinoUid;
    if (typeof destino !== 'string' || !destino || destino === actorUid) {
      return { descartar: 'marcação sem destino válido' };
    }
    const alvo = tipo === 'mencao_post'
      ? await db.ler(`posts/${pedido.postId}`)
      : await db.ler(`comments/${pedido.commentId}`);
    if (!alvo || alvo.authorUid !== actorUid
      || (tipo === 'mencao_comentario' && alvo.postId !== pedido.postId)) {
      return { descartar: 'marcação não confere' };
    }
    if (alvo.mencionaTodos === true) {
      return { descartar: 'marcação com @todos: coberto pelo push de @todos' };
    }
    const destinoDoc = await db.ler(`users/${destino}`);
    if (!destinoDoc || !textoMencionaNick(alvo.text, destinoDoc.nick)) {
      return { descartar: 'texto não marca o destino' };
    }
    if (tipo === 'mencao_comentario') {
      // Autor do post (ou do comentário raiz respondido) já recebe o
      // push de comentário/resposta: não duplicar p/ a mesma pessoa.
      let jaAvisado;
      if (alvo.respostaA) {
        const pai = await db.ler(`comments/${alvo.respostaA}`);
        jaAvisado = pai?.authorUid;
      } else {
        const post = await db.ler(`posts/${pedido.postId}`);
        jaAvisado = post?.authorUid;
      }
      if (destino === jaAvisado) return { descartar: 'destino já avisado pelo comentário' };
    }
    if (!(await podeReceber(db, destino))) return { descartar: 'destinatário sem notificações' };
    const n = montarNotificacao(tipo, {
      actorNick, postId: pedido.postId, commentId: pedido.commentId,
      trecho: trecho(alvo.text),
    });
    return { enviados: await enviar(env, [destino], n, pedido.id) };
  }

  if (tipo === 'curtida_post' || tipo === 'curtida_comentario') {
    const alvo = tipo === 'curtida_post'
      ? await db.ler(`posts/${pedido.postId}`)
      : await db.ler(`comments/${pedido.commentId}`);
    if (!alvo || !(alvo.likes ?? []).includes(actorUid)) return { descartar: 'curtida não confere' };
    const destino = alvo.authorUid;
    if (!destino || destino === actorUid) return { descartar: 'curtida no próprio conteúdo' };
    if (!(await podeReceber(db, destino))) return { descartar: 'destinatário sem notificações' };
    const n = montarNotificacao(tipo, {
      actorNick, postId: tipo === 'curtida_post' ? pedido.postId : alvo.postId,
      commentId: pedido.commentId,
    });
    return { enviados: await enviar(env, [destino], n, pedido.id) };
  }

  // comentario: alguém comentou (respondeu) o post de outra pessoa.
  const comentario = await db.ler(`comments/${pedido.commentId}`);
  if (!comentario || comentario.authorUid !== actorUid || comentario.postId !== pedido.postId) {
    return { descartar: 'comentário não confere' };
  }
  if (comentario.mencionaTodos === true) {
    return { descartar: 'comentário com @todos: coberto pelo push de @todos' };
  }
  // Resposta a comentário avisa o autor do comentário raiz (conferido
  // no documento pai, não no campo respostaAutorUid); comentário comum
  // avisa o autor do post.
  let destino;
  let ehResposta = false;
  if (comentario.respostaA) {
    const pai = await db.ler(`comments/${comentario.respostaA}`);
    if (!pai || pai.postId !== pedido.postId) return { descartar: 'resposta sem pai válido' };
    destino = pai.authorUid;
    ehResposta = true;
  } else {
    const post = await db.ler(`posts/${pedido.postId}`);
    destino = post?.authorUid;
  }
  if (!destino || destino === actorUid) return { descartar: 'comentário no próprio conteúdo' };
  if (!(await podeReceber(db, destino))) return { descartar: 'destinatário sem notificações' };
  const n = montarNotificacao('comentario', {
    actorNick, postId: pedido.postId, commentId: pedido.commentId,
    trecho: trecho(comentario.text), ehResposta,
  });
  return { enviados: await enviar(env, [destino], n, pedido.id) };
}

export async function processarFila(env, db, enviar = enviarOneSignal) {
  const pendentes = await db.consultar('pushFila', 'status', 'pendente', 50);
  // Presos em "processando" há +15 min (worker caiu no meio): tenta de novo.
  const presos = (await db.consultar('pushFila', 'status', 'processando', 50))
    .filter((p) => Date.now() - Date.parse(p.processandoEm ?? 0) > 15 * 60_000);
  for (const pedido of [...pendentes, ...presos]) {
    const tentativas = (pedido.tentativas ?? 0) + 1;
    // Claim atômico ANTES de processar/enviar (todos os tipos, igual ao
    // reset SC): documento pushEstado/fila-{id} só nasce uma vez. Se o
    // status final não gravar, o OneSignal der erro depois de entregar
    // ou o cron repetir/concorrer, o 409 impede reenvio — nunca spam.
    // Preço: falha transitória após o claim perde esse push (preferível).
    let reivindicou;
    try {
      reivindicou = await db.criarSeNaoExiste('pushEstado', `fila-${pedido.id}`, {
        pedidoId: pedido.id, tipo: pedido.tipo ?? '', status: 'processando',
        reivindicadoEm: new Date().toISOString(),
      });
    } catch (err) {
      console.error('pushFila claim', pedido.id, err);
      continue; // sem claim confirmado, NÃO envia (anti-spam)
    }
    if (!reivindicou) {
      await db.gravar(`pushFila/${pedido.id}`, {
        status: 'descartado', erro: 'duplicado: claim já existia',
        processadoEm: new Date().toISOString(),
      }).catch(() => undefined);
      continue;
    }
    try {
      await db.gravar(`pushFila/${pedido.id}`, {
        status: 'processando', tentativas, processandoEm: new Date().toISOString(),
      });
      const resultado = await processarPedido(env, db, pedido, enviar);
      await db.gravar(`pushFila/${pedido.id}`, {
        status: resultado.descartar ? 'descartado' : 'enviado',
        enviados: resultado.enviados ?? 0,
        ...(resultado.descartar ? { erro: resultado.descartar } : {}),
        processadoEm: new Date().toISOString(),
      });
    } catch (err) {
      console.error('pushFila', pedido.id, err);
      // Claim já consumido: NUNCA voltar p/ pendente (reenviaria).
      await db.gravar(`pushFila/${pedido.id}`, {
        status: 'erro',
        erro: String(err?.message ?? err).slice(0, 300),
      }).catch(() => undefined);
    }
  }
  return pendentes.length + presos.length;
}

export async function processarResetSC(env, db, enviar = enviarOneSignal, agora = new Date()) {
  const { dia, hora } = agoraSP(agora);
  const horaAlvo = Number(env.RESET_SC_HORA_SP ?? 8);
  // Janela de 3h a partir da hora alvo: fora dela não envia (evita
  // disparo atrasado/spam se o worker voltar no meio do dia).
  if (hora < horaAlvo || hora >= horaAlvo + 3) return false;
  // Reivindicação atômica ANTES de enviar: documento do dia só nasce
  // uma vez; cron repetido/concorrente encontra 409 e não reenvia.
  // Se o envio falhar depois da reivindicação, perde o aviso do dia
  // (preferível a spam a cada minuto).
  const reivindicou = await db.criarSeNaoExiste('pushEstado', `resetSc-${dia}`, {
    dia, status: 'processando', reivindicadoEm: new Date().toISOString(),
  });
  if (!reivindicou) return false;
  const uids = await todosQuePodemReceber(db);
  const enviados = uids.length
    ? await enviar(env, uids, montarNotificacao('reset_sc', {}), `reset-sc-${dia}`)
    : 0;
  await db.gravar(`pushEstado/resetSc-${dia}`, {
    status: 'enviado', enviados, enviadoEm: new Date().toISOString(),
  }).catch((err) => console.error('resetSc gravar estado', err));
  // Espelho legado p/ leitura humana.
  await db.gravar('pushEstado/resetSc', { dia, enviados, enviadoEm: new Date().toISOString() })
    .catch(() => undefined);
  return true;
}

async function executar(env) {
  const db = new Firestore(env, await tokenGoogle(env));
  const fila = await processarFila(env, db);
  const reset = await processarResetSC(env, db);
  console.log(JSON.stringify({ fila, reset }));
  return { fila, reset };
}

export default {
  async scheduled(_evento, env, ctx) {
    ctx.waitUntil(executar(env));
  },
  // Healthcheck manual (sem segredos na resposta). Não dispara envio:
  // disparo manual é pelo painel do Cloudflare (Triggers > Cron > Test).
  async fetch() {
    return Response.json({ ok: true, servico: 'hydra-push-worker' });
  },
};
