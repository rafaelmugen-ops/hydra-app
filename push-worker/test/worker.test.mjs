import assert from 'node:assert/strict';
import test from 'node:test';
import { agoraSP, montarNotificacao, trecho } from '../src/worker.js';

test('evento avisa todos com data/hora', () => {
  const n = montarNotificacao('evento', { titulo: 'Treino TO', quando: '30/12, 21:00', eventId: 'e1' });
  assert.match(n.texto, /Treino TO — 30\/12, 21:00/);
  assert.equal(n.data.eventId, 'e1');
});
test('curtida e comentário abrem no post/comentário', () => {
  assert.match(montarNotificacao('curtida_post', { actorNick: 'Pomba', postId: 'p1' }).url, /\?post=p1$/);
  const c = montarNotificacao('comentario', { actorNick: 'Pomba', postId: 'p1', commentId: 'c1', trecho: 'boa!' });
  assert.match(c.texto, /Pomba comentou seu post/);
  assert.match(c.url, /comment=c1$/);
  const r = montarNotificacao('comentario', { actorNick: 'Pomba', postId: 'p1', commentId: 'c2', ehResposta: true });
  assert.match(r.texto, /Pomba respondeu seu comentário/);
});
test('@todos avisa todos e abre no post/comentário', () => {
  const p = montarNotificacao('mencao_todos_post', { actorNick: 'Sazon', postId: 'p1', trecho: 'treino hoje' });
  assert.match(p.texto, /Sazon marcou todos num post/);
  assert.match(p.url, /\?post=p1$/);
  const c = montarNotificacao('mencao_todos_comentario', { actorNick: 'Sazon', postId: 'p1', commentId: 'c1' });
  assert.match(c.texto, /marcou todos num comentário/);
  assert.match(c.url, /comment=c1$/);
});
test('reset de SC cita 150 até 200', () => {
  assert.match(montarNotificacao('reset_sc', {}).texto, /150 SC base, até 200/);
});
test('trecho corta e agoraSP usa São Paulo', () => {
  assert.equal(trecho('a'.repeat(100)).length, 80);
  // 2026-12-30T11:00Z = 08:00 em São Paulo (UTC-3).
  assert.deepEqual(agoraSP(new Date('2026-12-30T11:00:00Z')), { dia: '2026-12-30', hora: 8 });
});

import { processarResetSC } from '../src/worker.js';

function fakeDb() {
  const docs = new Map();
  return {
    docs,
    async criarSeNaoExiste(colecao, id, campos) {
      const k = `${colecao}/${id}`;
      if (docs.has(k)) return false;
      docs.set(k, campos); return true;
    },
    async gravar(caminho, campos) { docs.set(caminho, { ...(docs.get(caminho) ?? {}), ...campos }); },
    async listar() { return [{ id: 'u1' }]; },
    async ler(caminho) { return caminho.endsWith('privado/notificacoes') ? { ativo: true } : null; },
  };
}

test('reset SC envia uma vez só, mesmo com cron repetido', async () => {
  const db = fakeDb(); let envios = 0;
  const enviar = async () => { envios += 1; return 1; };
  const env = { RESET_SC_HORA_SP: '8' };
  const as8 = new Date('2026-12-30T11:00:00Z'); // 08:00 SP
  assert.equal(await processarResetSC(env, db, enviar, as8), true);
  assert.equal(await processarResetSC(env, db, enviar, as8), false);
  assert.equal(await processarResetSC(env, db, enviar, new Date('2026-12-30T11:01:00Z')), false);
  assert.equal(envios, 1);
  assert.equal(db.docs.get('pushEstado/resetSc-2026-12-30').status, 'enviado');
});

test('reset SC fora da janela (tarde) não envia', async () => {
  const db = fakeDb(); let envios = 0;
  const enviar = async () => { envios += 1; return 1; };
  // 17:14Z = 14:14 SP, horário do spam relatado.
  assert.equal(await processarResetSC({ RESET_SC_HORA_SP: '8' }, db, enviar, new Date('2026-12-30T17:14:00Z')), false);
  assert.equal(envios, 0);
});

test('reset SC: falha ao gravar estado final não reenvia', async () => {
  const db = fakeDb();
  db.gravar = async () => { throw new Error('firestore fora'); };
  let envios = 0;
  const enviar = async () => { envios += 1; return 1; };
  const as8 = new Date('2026-12-30T11:00:00Z');
  assert.equal(await processarResetSC({ RESET_SC_HORA_SP: '8' }, db, enviar, as8), true);
  assert.equal(await processarResetSC({ RESET_SC_HORA_SP: '8' }, db, enviar, as8), false);
  assert.equal(envios, 1);
});

import { processarFila } from '../src/worker.js';

// Fila fake: consultar SEMPRE devolve o mesmo pendente (simula status
// final não gravando / cron repetindo) — o claim tem que segurar.
function fakeDbFila(pedido) {
  const docs = new Map();
  return {
    docs,
    async criarSeNaoExiste(colecao, id, campos) {
      const k = `${colecao}/${id}`;
      if (docs.has(k)) return false;
      docs.set(k, campos); return true;
    },
    async gravar(caminho, campos) { docs.set(caminho, { ...(docs.get(caminho) ?? {}), ...campos }); },
    async consultar(_c, _campo, valor) { return valor === 'pendente' ? [pedido] : []; },
    async listar() { return [{ id: 'sazon' }, { id: 'u1' }]; },
    async ler(caminho) {
      if (caminho === 'users/sazon') return { nick: 'Sazon', cargo: 'fundador' };
      if (caminho.endsWith('privado/notificacoes')) return { ativo: true };
      if (caminho === 'posts/p1') return { authorUid: 'sazon', mencionaTodos: true, text: '@todos NOVA ATUALIZAÇÃO', likes: ['u1'] };
      if (caminho === 'users/u1') return { nick: 'TyR' };
      return null;
    },
  };
}

test('@todos: cron repetido/status preso não reenvia (claim atômico)', async () => {
  const pedido = { id: 'mencao-todos-post-p1', tipo: 'mencao_todos_post', actorUid: 'sazon', postId: 'p1', tentativas: 0 };
  const db = fakeDbFila(pedido); let envios = 0;
  const enviar = async () => { envios += 1; return 1; };
  await processarFila({}, db, enviar);
  await processarFila({}, db, enviar);
  await processarFila({}, db, enviar);
  assert.equal(envios, 1);
});

test('@todos: erro depois de enviar não volta p/ pendente nem reenvia', async () => {
  const pedido = { id: 'mencao-todos-post-p1', tipo: 'mencao_todos_post', actorUid: 'sazon', postId: 'p1', tentativas: 0 };
  const db = fakeDbFila(pedido); let tentativasEnvio = 0;
  const enviar = async () => { tentativasEnvio += 1; throw new Error('OneSignal erro parcial'); };
  await processarFila({}, db, enviar);
  await processarFila({}, db, enviar);
  assert.equal(tentativasEnvio, 1);
  assert.equal(db.docs.get('pushFila/mencao-todos-post-p1').status, 'descartado'); // 2ª vez: claim já existia
});

test('curtida: claim vale p/ todos os tipos', async () => {
  const pedido = { id: 'curtida-post-p1-u1', tipo: 'curtida_post', actorUid: 'u1', postId: 'p1', tentativas: 0 };
  const db = fakeDbFila(pedido); let envios = 0;
  const enviar = async () => { envios += 1; return 1; };
  await processarFila({}, db, enviar);
  await processarFila({}, db, enviar);
  assert.equal(envios, 1);
});

import { textoMencionaNick } from '../src/worker.js';

test('marcação individual: texto e abertura no post/comentário', () => {
  const p = montarNotificacao('mencao_post', { actorNick: 'Sazon', postId: 'p1', trecho: '@TyR treino' });
  assert.match(p.texto, /Sazon marcou você num post/);
  assert.match(p.url, /\?post=p1$/);
  const c = montarNotificacao('mencao_comentario', { actorNick: 'Sazon', postId: 'p1', commentId: 'c1' });
  assert.match(c.texto, /marcou você num comentário/);
  assert.match(c.url, /comment=c1$/);
});

test('textoMencionaNick: fronteira, acento e link', () => {
  assert.equal(textoMencionaNick('@TyR bora', 'TyR'), true);
  assert.equal(textoMencionaNick('oi (@Zé da Caixa) vem', 'Zé da Caixa'), true);
  assert.equal(textoMencionaNick('@Leonardo oi', 'Leo'), false);
  assert.equal(textoMencionaNick('veja https://youtube.com/@TyR', 'TyR'), false);
  assert.equal(textoMencionaNick('email@TyR.com', 'TyR'), false);
});

// Marcação individual na fila: post do sazon marcando @TyR (u1).
function fakeDbMencao(pedido, textoPost = '@TyR treino hoje') {
  const docs = new Map();
  return {
    docs,
    async criarSeNaoExiste(colecao, id, campos) {
      const k = `${colecao}/${id}`;
      if (docs.has(k)) return false;
      docs.set(k, campos); return true;
    },
    async gravar(caminho, campos) { docs.set(caminho, { ...(docs.get(caminho) ?? {}), ...campos }); },
    async consultar(_c, _campo, valor) { return valor === 'pendente' ? [pedido] : []; },
    async listar() { return [{ id: 'sazon' }, { id: 'u1' }]; },
    async ler(caminho) {
      if (caminho === 'users/sazon') return { nick: 'Sazon', cargo: 'fundador' };
      if (caminho === 'users/u1') return { nick: 'TyR' };
      if (caminho.endsWith('privado/notificacoes')) return { ativo: true };
      if (caminho === 'posts/p1') return { authorUid: 'sazon', text: textoPost, likes: [] };
      if (caminho === 'comments/c1') return { authorUid: 'sazon', postId: 'p1', text: '@TyR olha isso', likes: [] };
      return null;
    },
  };
}

test('marcação em post: envia 1x p/ o destino (external_id), cron repetido não reenvia', async () => {
  const pedido = { id: 'mencao-post-p1-u1', tipo: 'mencao_post', actorUid: 'sazon', postId: 'p1', destinoUid: 'u1', tentativas: 0 };
  const db = fakeDbMencao(pedido); const destinos = [];
  const enviar = async (_env, uids) => { destinos.push(...uids); return uids.length; };
  await processarFila({}, db, enviar);
  assert.equal(db.docs.get('pushFila/mencao-post-p1-u1').status, 'enviado');
  await processarFila({}, db, enviar);
  assert.deepEqual(destinos, ['u1']);
});

test('marcação forjada (texto não marca o destino) não envia', async () => {
  const pedido = { id: 'mencao-post-p1-u1', tipo: 'mencao_post', actorUid: 'sazon', postId: 'p1', destinoUid: 'u1', tentativas: 0 };
  const db = fakeDbMencao(pedido, 'post sem marcar ninguém'); let envios = 0;
  await processarFila({}, db, async () => { envios += 1; return 1; });
  assert.equal(envios, 0);
  assert.equal(db.docs.get('pushFila/mencao-post-p1-u1').status, 'descartado');
});

test('marcação em comentário p/ terceiro envia', async () => {
  // Comentário do sazon no post p1 (autor sazon) marcando @TyR: terceiro recebe.
  const pedido = { id: 'mencao-comentario-c1-u1', tipo: 'mencao_comentario', actorUid: 'sazon', postId: 'p1', commentId: 'c1', destinoUid: 'u1', tentativas: 0 };
  const db = fakeDbMencao(pedido); const destinos = [];
  await processarFila({}, db, async (_e, uids) => { destinos.push(...uids); return 1; });
  assert.deepEqual(destinos, ['u1']);
});

test('marcação em comentário p/ autor do post: descartada (já recebe o de comentário)', async () => {
  const pedido = { id: 'mencao-comentario-c1-u1', tipo: 'mencao_comentario', actorUid: 'sazon', postId: 'p1', commentId: 'c1', destinoUid: 'u1', tentativas: 0 };
  const db = fakeDbMencao(pedido);
  const lerOriginal = db.ler.bind(db);
  db.ler = async (caminho) => (caminho === 'posts/p1'
    ? { authorUid: 'u1', text: 'post do TyR', likes: [] }
    : lerOriginal(caminho));
  let envios = 0;
  await processarFila({}, db, async () => { envios += 1; return 1; });
  assert.equal(envios, 0);
  assert.equal(db.docs.get('pushFila/mencao-comentario-c1-u1').status, 'descartado');
});
